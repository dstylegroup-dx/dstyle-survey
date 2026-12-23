require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { app } = require('@azure/functions');
const { CosmosClient } = require('@azure/cosmos');
const { EmailClient } = require('@azure/communication-email');
const { BlobServiceClient, StorageSharedKeyCredential, generateBlobSASQueryParameters, BlobSASPermissions, SASProtocol } = require('@azure/storage-blob');
const crypto = require('crypto');
const { Pool } = require('pg');

// ----------------------------------------------------
// 📁 Blob Storage ユーティリティ
// ----------------------------------------------------
function getBlobServiceClient() {
    return BlobServiceClient.fromConnectionString(process.env.BLOB_CONNECTION_STRING);
}

function getStorageCredential() {
    // 接続文字列からAccountNameとAccountKeyを取得
    const connStr = process.env.BLOB_CONNECTION_STRING || '';
    const nameMatch = connStr.match(/AccountName=([^;]+)/);
    const keyMatch  = connStr.match(/AccountKey=([^;]+)/);
    if (!nameMatch || !keyMatch) return null;
    return {
        accountName: nameMatch[1],
        credential: new StorageSharedKeyCredential(nameMatch[1], keyMatch[1])
    };
}

function generateSasUrl(blobName, permissions, expiryMinutes = 60) {
    const cred = getStorageCredential();
    if (!cred) throw new Error('Blob Storage 認証情報が取得できません');
    const containerName = process.env.BLOB_CONTAINER_NAME || 'survey-files';
    const startsOn = new Date();
    const expiresOn = new Date(Date.now() + expiryMinutes * 60 * 1000);
    const sasParams = generateBlobSASQueryParameters(
        {
            containerName,
            blobName,
            permissions: BlobSASPermissions.parse(permissions),
            startsOn,
            expiresOn,
            protocol: SASProtocol.Https
        },
        cred.credential
    );
    return `https://${cred.accountName}.blob.core.windows.net/${containerName}/${blobName}?${sasParams.toString()}`;
}


// ----------------------------------------------------
// 🔒 セキュリティヘッダー共通設定
// ----------------------------------------------------
const SECURITY_HEADERS = {
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'Strict-Transport-Security': 'max-age=31536000',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"
};

function secureJson(body, status = 200) {
    return { status, headers: SECURITY_HEADERS, jsonBody: body };
}

// ----------------------------------------------------
// 🤖 AI提案生成（Azure OpenAI）
// ----------------------------------------------------
async function callAzureOpenAI(systemPrompt, userPrompt, expectJson) {
    const endpoint = process.env.AOAI_ENDPOINT;
    const apiKey = process.env.AOAI_API_KEY;
    const deployment = process.env.AOAI_DEPLOYMENT || 'gpt-4o-mini';
    const apiVersion = process.env.AOAI_API_VERSION || '2025-01-01-preview';
    if (!endpoint || !apiKey) return null;

    try {
        const url = `${endpoint.replace(/\/$/, '')}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
            body: JSON.stringify({
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: userPrompt }
                ],
                temperature: 0.7,
                max_tokens: 800,
                response_format: expectJson ? { type: 'json_object' } : undefined
            })
        });
        if (!res.ok) return null;
        const data = await res.json();
        const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        if (!content) return null;

        if (expectJson) {
            try {
                const parsed = JSON.parse(content);
                return { format: 'structured', sections: parsed };
            } catch (e) {
                return null;
            }
        }
        return { format: 'text', text: content.trim() };
    } catch (e) {
        return null;
    }
}

async function generateAiSuggestion(survey, answers) {
    // 質問ラベルと回答を整形してAIに渡す
    const questions = survey.questions || [];
    const answerLines = questions.map(q => {
        const val = answers[q.id];
        if (val === undefined || val === null || val === '') return null;
        return `${q.label}: ${val}`;
    }).filter(Boolean).join('\n');

    const format = survey.aiOutputFormat || 'text';
    let systemPrompt, userPrompt, expectJson = false;

    if (format === 'structured') {
        const sections = survey.aiSections || [];
        if (sections.length === 0) return null;
        expectJson = true;
        const sectionDesc = sections.map(s => `- "${s.label}": ${s.instruction || '回答内容に基づいて提案してください'}`).join('\n');
        systemPrompt = 'あなたはアンケート回答に基づいてお客様への提案を行うアシスタントです。必ず指定されたJSON形式のみで出力し、それ以外の文章は一切含めないでください。';
        userPrompt = `以下はお客様のアンケート回答です。\n\n【回答内容】\n${answerLines}\n\n【出力する項目とその指示】\n${sectionDesc}\n\n上記の項目それぞれについて、回答内容を踏まえた提案文を作成し、必ず次のJSON形式のみで出力してください（説明文・前置き・コードブロックは不要です）:\n{\n${sections.map(s => `  "${s.label}": "（ここに提案文）"`).join(',\n')}\n}`;
    } else {
        systemPrompt = 'あなたはアンケート回答に基づいてお客様への提案を行うアシスタントです。';
        const customInstruction = survey.aiPrompt || '回答内容を踏まえて、お客様へのおすすめや提案を作成してください。';
        userPrompt = `以下はお客様のアンケート回答です。\n\n【回答内容】\n${answerLines}\n\n【指示】\n${customInstruction}\n\n300文字程度で、お客様に向けた丁寧な文章で出力してください。`;
    }

    return callAzureOpenAI(systemPrompt, userPrompt, expectJson);
}

// 体質診断用のAI提案生成（質問・選択肢の回答配列から生成）
async function generateDiagnosisAiSuggestion(diagnosis, resultTitle, answeredChoices) {
    const answerLines = (answeredChoices || []).map(a => `${a.question}: ${a.answer}`).join('\n');
    if (!answerLines) return null;

    const format = diagnosis.aiOutputFormat || 'text';
    let systemPrompt, userPrompt, expectJson = false;

    if (format === 'structured') {
        const sections = diagnosis.aiSections || [];
        if (sections.length === 0) return null;
        expectJson = true;
        const sectionDesc = sections.map(s => `- "${s.label}": ${s.instruction || '回答内容に基づいてコメントしてください'}`).join('\n');
        systemPrompt = 'あなたは体質診断の結果に基づいてお客様へアドバイスを行うアシスタントです。必ず指定されたJSON形式のみで出力し、それ以外の文章は一切含めないでください。';
        userPrompt = `以下はお客様の体質診断の回答と結果です。\n\n【診断結果タイプ】\n${resultTitle || ''}\n\n【質問への回答】\n${answerLines}\n\n【出力する項目とその指示】\n${sectionDesc}\n\n上記の項目それぞれについて、診断結果と回答内容を踏まえたコメントを作成し、必ず次のJSON形式のみで出力してください（説明文・前置き・コードブロックは不要です）:\n{\n${sections.map(s => `  "${s.label}": "（ここにコメント）"`).join(',\n')}\n}`;
    } else {
        systemPrompt = 'あなたは体質診断の結果に基づいてお客様へアドバイスを行うアシスタントです。';
        const customInstruction = diagnosis.aiPrompt || '診断結果と回答内容を踏まえて、お客様へのアドバイスやおすすめを作成してください。';
        userPrompt = `以下はお客様の体質診断の回答と結果です。\n\n【診断結果タイプ】\n${resultTitle || ''}\n\n【質問への回答】\n${answerLines}\n\n【指示】\n${customInstruction}\n\n250文字程度で、お客様に向けた丁寧な文章で出力してください。`;
    }

    return callAzureOpenAI(systemPrompt, userPrompt, expectJson);
}

// ----------------------------------------------------
// 🔑 トークン管理（Cosmos DB永続化）
// ----------------------------------------------------
async function getContainer() {
    const client = new CosmosClient(process.env.COSMOS_CONNECTION);
    return client.database(process.env.COSMOS_DATABASE).container(process.env.COSMOS_CONTAINER);
}

async function issueToken(tenant, info) {
    const container = await getContainer();
    const token = crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    await container.items.upsert(Object.assign({
        id: 'token_' + token,
        docType: 'auth_token',
        tenant,
        token,
        expiresAt
    }, info || {}));   // 利用者名などを併せて保存（削除者の記録に使う）
    return token;
}

// ロール付きトークンの発行（チーフ／社員用）
// role: 'chief' | 'staff'、salonCode: チーフの場合のみ
async function issueScopedToken(meta) {
    const container = await getContainer();
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(); // 8時間
    await container.items.upsert(Object.assign({
        id: 'token_' + token,
        docType: 'auth_token',
        tenant: 'auth_token',
        token,
        expiresAt
    }, meta || {}));
    return token;
}

// トークンドキュメントを取得（期限切れは削除して null）
async function getTokenDoc(token) {
    if (!token) return null;
    try {
        const container = await getContainer();
        const { resource } = await container.item('token_' + token, 'auth_token').read();
        if (!resource) return null;
        if (new Date(resource.expiresAt) < new Date()) {
            await container.item('token_' + token, 'auth_token').delete().catch(() => {});
            return null;
        }
        return resource;
    } catch (e) {
        return null;
    }
}

// 既定は管理者ロールのみ許可。role未設定の既存トークンは admin 扱い（後方互換）。
// これによりチーフ／社員トークンでは既存の管理系APIを一切呼べない。
async function verifyToken(token, allowedRoles) {
    const doc = await getTokenDoc(token);
    if (!doc) return false;
    const roles = allowedRoles || ['admin'];
    const role = doc.role || 'admin';
    return roles.indexOf(role) >= 0;
}

// ----------------------------------------------------
// 📧 メール送信ユーティリティ
// ----------------------------------------------------
async function sendThankYouEmail({ toAddress, subject, bodyText, senderName }) {
    const connectionString = process.env.COMMUNICATION_CONNECTION_STRING;
    const senderAddress = process.env.EMAIL_SENDER_ADDRESS;
    if (!connectionString || !senderAddress) return { success: false, error: '環境変数未設定' };

    const client = new EmailClient(connectionString);
    const message = {
        senderAddress,
        replyTo: [{ address: senderAddress, displayName: senderName || '' }],
        content: {
            subject,
            plainText: bodyText,
        },
        recipients: {
            to: [{ address: toAddress }],
        },
    };
    try {
        const poller = await client.beginSend(message);
        await poller.pollUntilDone();
        return { success: true };
    } catch (e) {
        return { success: false, error: e.message };
    }
}

// ----------------------------------------------------
// 🔐 【認証】
// ----------------------------------------------------
app.http('auth', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const { password, tenant } = await request.json();
            if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };

            const envKey = 'ADMIN_PASSWORD_' + tenant.toUpperCase().replace(/-/g, '_');
            const correctPW = process.env[envKey];
            if (!correctPW) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: 'このテナントは設定されていません' } };

            const container = await getContainer();

            if (password === correctPW) {
                // パスワード認証は個人が特定できないため、テナント名を記録する
                const token = await issueToken('auth_token', { userName: tenant + '（パスワード認証）' });
                await container.items.create({
                    id: crypto.randomUUID(),
                    docType: 'access_log',
                    tenant,
                    result: 'success',
                    ip: request.headers.get('x-forwarded-for') || request.headers.get('client-ip') || 'unknown',
                    createdAt: new Date().toISOString()
                }).catch(() => {});
                return secureJson({ token });
            }
            await container.items.create({
                id: crypto.randomUUID(),
                docType: 'access_log',
                tenant,
                result: 'failure',
                ip: request.headers.get('x-forwarded-for') || request.headers.get('client-ip') || 'unknown',
                createdAt: new Date().toISOString()
            }).catch(() => {});
            return secureJson({ error: 'パスワードが違います' }, 401);
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📅 【期間管理】
// ----------------------------------------------------
app.http('period', {
    methods: ['GET', 'POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const url = new URL(request.url);
            const container = await getContainer();

            if (request.method === 'GET') {
                const tenant = url.searchParams.get('tenant');
                const surveyId = url.searchParams.get('surveyId');
                const id = surveyId ? 'period_survey_' + surveyId : 'period_' + tenant;
                const pk = surveyId ? 'survey_period' : tenant;
                if (!tenant && !surveyId) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant または surveyId は必須です' } };
                try {
                    const { resource } = await container.item(id, pk).read();
                    return { status: 200, headers: SECURITY_HEADERS, jsonBody: { startDate: resource ? resource.startDate : null, endDate: resource ? resource.endDate : null } };
                } catch (e) {
                    return { status: 200, headers: SECURITY_HEADERS, jsonBody: { startDate: null, endDate: null } };
                }
            }

            if (request.method === 'POST') {
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
                const body = await request.json().catch(() => ({}));
                const { tenant, surveyId, startDate, endDate } = body;
                const id = surveyId ? 'period_survey_' + surveyId : 'period_' + tenant;
                const pk = surveyId ? 'survey_period' : tenant;
                await container.items.upsert({ id, tenant: pk, startDate: startDate || null, endDate: endDate || null, updatedAt: new Date().toISOString() });
                clearCache('bodydate:');   // 採寸の基準日は開始日から決まる
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: { status: 'ok', startDate, endDate } };
            }
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📦 【既存ログ】互換維持
// ----------------------------------------------------
app.http('log', {
    methods: ['POST', 'GET', 'DELETE'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            if (request.method === 'GET' || request.method === 'DELETE') {
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            }
            const container = await getContainer();

            if (request.method === 'DELETE') {
                const url = new URL(request.url);
                const id = url.searchParams.get('id');
                const tenant = url.searchParams.get('tenant');
                if (!id || !tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'id と tenant は必須です' } };
                // 論理削除（データは残し、削除済みの印を付ける）
                const delUser = await getTokenDoc(request.headers.get('x-admin-token'));
                await softDelete(container, id, tenant, delUser ? (delUser.userName || delUser.userEmail) : '');
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: { status: 'deleted' } };
            }

            if (request.method === 'GET') {
                const url = new URL(request.url);
                const tenant = url.searchParams.get('tenant');
                const type = url.searchParams.get('type');
                if (!tenant || !type) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant と type の指定は必須です' } };
                const { resources } = await container.items.query({
                    query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.type = @type",
                    parameters: [{ name: "@tenant", value: tenant }, { name: "@type", value: type }]
                }).fetchAll();
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: resources };
            }

            const body = await request.json() || {};
            const { tenant, type, data } = body;
            if (!tenant || !type) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant と type は必須です' } };
            await container.items.create({ id: crypto.randomUUID(), tenant, type, ...data, createdAt: new Date().toISOString() });
            return { status: 201, headers: SECURITY_HEADERS, jsonBody: { status: 'ok' } };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📋 【アンケート定義】CRUD
// ----------------------------------------------------
app.http('surveys', {
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const url = new URL(request.url);
            const container = await getContainer();

            if (request.method === 'GET') {
                const tenant = url.searchParams.get('tenant');
                const id = url.searchParams.get('id');
                if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };
                if (id) {
                    const { resource } = await container.item(id, tenant).read();
                    // 応募資格の確認が必要なフォームは、画面で送信前に確認できるよう印を付けて返す
                    const body = resource && ENTRY_WEIGHT_CHECK[resource.id] ? Object.assign({}, resource, { entryCheck: true }) : resource;
                    return { status: 200, headers: SECURITY_HEADERS, jsonBody: body };
                }
                const { resources } = await container.items.query({
                    query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.docType = 'survey_definition' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false) ORDER BY c.createdAt DESC",
                    parameters: [{ name: "@tenant", value: tenant }]
                }).fetchAll();
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: resources };
            }

            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };

            if (request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const { tenant, title, description, questions, active, thanksMessage, isContest, contestGroupId, contestGroupTitle, contestRole, confirmEnabled, gpCheckEnabled, gpExcludeDivisions, aiSuggestionEnabled, aiOutputFormat, aiPrompt, aiSections } = body;
                if (!tenant || !title) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant と title は必須です' } };
                const newSurvey = {
                    id: 'survey_' + crypto.randomUUID(),
                    docType: 'survey_definition',
                    tenant, title,
                    description: description || '',
                    questions: questions || [],
                    active: active !== undefined ? active : true,
                    thanksMessage: thanksMessage || '',
                    isContest: isContest === true,
                    contestGroupId: contestGroupId || null,
                    contestGroupTitle: contestGroupTitle || null,
                    contestRole: contestRole || null,
                    confirmEnabled: confirmEnabled === true,     // 送信前の確認画面
                    gpCheckEnabled: gpCheckEnabled === true,     // 確認画面でGP倶楽部を照会
                    gpExcludeDivisions: gpExcludeDivisions || null,  // GP照会の対象外とする応募区分
                    aiSuggestionEnabled: aiSuggestionEnabled || false,
                    aiOutputFormat: aiOutputFormat || 'text',
                    aiPrompt: aiPrompt || '',
                    aiSections: aiSections || [],
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString()
                };
                await container.items.create(newSurvey);
                return { status: 201, headers: SECURITY_HEADERS, jsonBody: newSurvey };
            }

            if (request.method === 'PUT') {
                const body = await request.json().catch(() => ({}));
                const { id, tenant, title, description, questions, active, thanksMessage, isContest, contestGroupId, contestGroupTitle, contestRole, confirmEnabled, gpCheckEnabled, gpExcludeDivisions, aiSuggestionEnabled, aiOutputFormat, aiPrompt, aiSections } = body;
                if (!id || !tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'id と tenant は必須です' } };
                const { resource: existing } = await container.item(id, tenant).read();
                const updated = {
                    ...existing,
                    title: title ?? existing.title,
                    description: description ?? existing.description,
                    questions: questions ?? existing.questions,
                    active: active !== undefined ? active : existing.active,
                    thanksMessage: thanksMessage !== undefined ? thanksMessage : (existing.thanksMessage || ''),
                    isContest: isContest !== undefined ? isContest : (existing.isContest || false),
                    contestGroupId: contestGroupId !== undefined ? contestGroupId : (existing.contestGroupId || null),
                    contestGroupTitle: contestGroupTitle !== undefined ? contestGroupTitle : (existing.contestGroupTitle || null),
                    contestRole: contestRole !== undefined ? contestRole : (existing.contestRole || null),
                    confirmEnabled: confirmEnabled !== undefined ? confirmEnabled : (existing.confirmEnabled || false),
                    gpCheckEnabled: gpCheckEnabled !== undefined ? gpCheckEnabled : (existing.gpCheckEnabled || false),
                    gpExcludeDivisions: gpExcludeDivisions !== undefined ? gpExcludeDivisions : (existing.gpExcludeDivisions || null),
                    aiSuggestionEnabled: aiSuggestionEnabled !== undefined ? aiSuggestionEnabled : (existing.aiSuggestionEnabled || false),
                    aiOutputFormat: aiOutputFormat !== undefined ? aiOutputFormat : (existing.aiOutputFormat || 'text'),
                    aiPrompt: aiPrompt !== undefined ? aiPrompt : (existing.aiPrompt || ''),
                    aiSections: aiSections !== undefined ? aiSections : (existing.aiSections || []),
                    updatedAt: new Date().toISOString()
                };
                await container.items.upsert(updated);
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: updated };
            }

            if (request.method === 'DELETE') {
                const id = url.searchParams.get('id');
                const tenant = url.searchParams.get('tenant');
                if (!id || !tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'id と tenant は必須です' } };
                // 論理削除（データは残し、削除済みの印を付ける）
                const delUser = await getTokenDoc(request.headers.get('x-admin-token'));
                await softDelete(container, id, tenant, delUser ? (delUser.userName || delUser.userEmail) : '');
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: { status: 'deleted' } };
            }

        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 💬 【回答データ】※送信時にメール自動送信
// ----------------------------------------------------
// 氏名・ふりがなを保存前に整形する
//   ・全角／半角をそろえる（半角カナ→全角、全角英数→半角）
//   ・前後の空白を除き、姓と名の間の空白は全角スペース1つにする
//   ・ふりがなはカタカナをひらがなにする
function formatPersonName(v, toHiragana) {
    let s = String(v).normalize('NFKC').trim().replace(/[\s　]+/g, '　');
    if (toHiragana) s = s.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
    return s;
}

// 設問名に「氏名」「ふりがな」を含む設問の回答を整形する（answers を直接書き換える）
function formatNameAnswers(survey, answers) {
    ((survey && survey.questions) || []).forEach(q => {
        const label = String(q.label || '');
        const isKana = label.includes('ふりがな');
        if (!isKana && !label.includes('氏名')) return;
        if (typeof answers[q.id] !== 'string') return;
        answers[q.id] = formatPersonName(answers[q.id], isKana);
    });
}

app.http('response', {
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const url = new URL(request.url);
            const container = await getContainer();

            if (request.method === 'GET' || request.method === 'DELETE' || request.method === 'PUT') {
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            }

            if (request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const { surveyId, tenant, answers, responseId } = body;
                if (!surveyId || !tenant || !answers) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'surveyId, tenant, answers は必須です' } };

                // アンケート定義（氏名の整形・AI提案で使う）。読めなくても回答は保存する
                let surveyDef = null;
                try {
                    ({ resource: surveyDef } = await container.item(surveyId, tenant).read());
                } catch (e) {
                    context.log(`[アンケート定義の取得エラー] tenant=${tenant} surveyId=${surveyId} error=${e.message}`);
                }

                // ── 氏名・ふりがなの整形（ダイアナのみ）──
                if (tenant === 'diana' && surveyDef) formatNameAnswers(surveyDef, answers);

                // ── 応募資格の確認（対象のフォームのみ）──
                // 画面でも送信前に確認しているが、画面を経由しない送信に備えてここでも確かめる。
                // 会員DBに問い合わせられない場合は止めない
                if (surveyDef && ENTRY_WEIGHT_CHECK[surveyDef.id]) {
                    const qs = findEntryCheckQuestions(surveyDef);
                    if (qs) {
                        try {
                            const st = await checkEntryEligibility(answers[qs.codeQ.id], answers[qs.nameQ.id], ENTRY_WEIGHT_CHECK[surveyDef.id].ratio);
                            if (ENTRY_CHECK_MESSAGES[st]) {
                                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: ENTRY_CHECK_MESSAGES[st], status: st } };
                            }
                        } catch (e) {
                            context.log(`[応募資格の確認エラー] surveyId=${surveyId} error=${e.message}`);
                        }
                    }
                }

                // ── メールアドレス 1日1回チェック（送信スキップ方式）──────
                const emailAnswer = Object.values(answers).find(v =>
                    typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())
                );
                let emailAlreadySentToday = false;
                if (emailAnswer) {
                    const todayJst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
                    const tomorrowJst = new Date(new Date(todayJst).getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
                    const { resources: dupCheck } = await container.items.query({
                        query: "SELECT TOP 1 c.id FROM c WHERE c.tenant = @tenant AND c.surveyId = @surveyId AND c.docType = 'survey_response' AND c.emailAddress = @email AND c.createdAt >= @today AND c.createdAt < @tomorrow AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
                        parameters: [
                            { name: "@tenant",   value: tenant },
                            { name: "@surveyId", value: surveyId },
                            { name: "@email",    value: emailAnswer.trim().toLowerCase() },
                            { name: "@today",    value: todayJst + 'T00:00:00.000Z' },
                            { name: "@tomorrow", value: tomorrowJst + 'T00:00:00.000Z' }
                        ]
                    }).fetchAll();
                    if (dupCheck.length > 0) {
                        emailAlreadySentToday = true; // 回答は保存するがメールはスキップ
                        context.log(`[重複メールスキップ] tenant=${tenant} surveyId=${surveyId} email=${emailAnswer.trim()}`);
                        // スキップもメールログに記録
                        await container.items.create({
                            id: crypto.randomUUID(),
                            docType: 'email_log',
                            tenant,
                            surveyId,
                            toAddress: emailAnswer.trim(),
                            subject: '（重複のためスキップ）',
                            senderName: '',
                            success: false,
                            skipped: true,
                            error: '同一メールアドレスへの本日2回目以降の送信のためスキップしました',
                            createdAt: new Date().toISOString()
                        }).catch(() => {});
                    }
                }
                // ────────────────────────────────────────────────────────

                // 回答を保存（2回目以降も保存する）
                const responseDoc = {
                    id: responseId || crypto.randomUUID(),
                    docType: 'survey_response',
                    surveyId, tenant, answers,
                    emailAddress: emailAnswer ? emailAnswer.trim().toLowerCase() : null,
                    createdAt: new Date().toISOString()
                };

                // AI提案生成（アンケート設定でONの場合のみ）
                let aiSuggestion = null;
                try {
                    if (surveyDef && surveyDef.aiSuggestionEnabled) {
                        aiSuggestion = await generateAiSuggestion(surveyDef, answers);
                    }
                } catch (e) {
                    context.log(`[AI提案エラー] tenant=${tenant} surveyId=${surveyId} error=${e.message}`);
                }
                if (aiSuggestion) responseDoc.aiSuggestion = aiSuggestion;

                await container.items.create(responseDoc);

                // メール送信（本日初回のみ）
                if (emailAnswer && !emailAlreadySentToday) {
                    try {
                        // アンケート個別設定 → テナント共通設定の順で取得
                        let emailSettings = null;
                        const surveySettingId = 'emailsettings_' + surveyId;
                        const tenantSettingId = 'emailsettings_tenant_' + tenant;
                        try {
                            const { resource } = await container.item(surveySettingId, tenant).read();
                            if (resource && resource.emailEnabled) emailSettings = resource;
                        } catch (e) {}
                        if (!emailSettings) {
                            try {
                                const { resource } = await container.item(tenantSettingId, tenant).read();
                                if (resource && resource.emailEnabled) emailSettings = resource;
                            } catch (e) {}
                        }
                        if (emailSettings) {
                            const emailResult = await sendThankYouEmail({
                                toAddress: emailAnswer.trim(),
                                subject: emailSettings.subject || 'アンケートへのご回答ありがとうございました',
                                bodyText: emailSettings.bodyText || '',
                                senderName: emailSettings.senderName || '',
                            });
                            await container.items.create({
                                id: crypto.randomUUID(),
                                docType: 'email_log',
                                tenant,
                                surveyId,
                                toAddress: emailAnswer.trim(),
                                subject: emailSettings.subject || 'アンケートへのご回答ありがとうございました',
                                senderName: emailSettings.senderName || '',
                                success: emailResult.success,
                                error: emailResult.error || null,
                                createdAt: new Date().toISOString()
                            }).catch(() => {});
                            context.log(`[メール送信] tenant=${tenant} to=${emailAnswer.trim()} success=${emailResult.success}${emailResult.error ? ' error=' + emailResult.error : ''}`);
                        }
                    } catch (e) {
                        context.log(`[メール送信エラー] tenant=${tenant} error=${e.message}`);
                    }
                }

                return { status: 201, headers: SECURITY_HEADERS, jsonBody: { status: 'ok', aiSuggestion: aiSuggestion || null } };
            }

            if (request.method === 'GET') {
                const surveyId = url.searchParams.get('surveyId');
                const tenant = url.searchParams.get('tenant');
                if (!surveyId || !tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'surveyId と tenant は必須です' } };
                const { resources } = await container.items.query({
                    query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.surveyId = @surveyId AND c.docType = 'survey_response' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false) ORDER BY c.createdAt DESC",
                    parameters: [{ name: "@tenant", value: tenant }, { name: "@surveyId", value: surveyId }]
                }).fetchAll();
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: resources };
            }

            if (request.method === 'PUT') {
                // 回答内容の修正（ダッシュボードからの管理者操作）
                const body = await request.json().catch(() => ({}));
                const { id, tenant, answers } = body;
                if (!id || !tenant || !answers || typeof answers !== 'object') {
                    return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'id, tenant, answers は必須です' } };
                }
                let existing = null;
                try {
                    const { resource } = await container.item(id, tenant).read();
                    existing = resource;
                } catch (e) {}
                if (!existing || existing.docType !== 'survey_response') {
                    return { status: 404, headers: SECURITY_HEADERS, jsonBody: { error: '対象の回答が見つかりません' } };
                }
                // 指定されたキーのみ上書き（部分更新）。修正履歴も保持
                existing.answers = existing.answers || {};
                const editedFields = {};
                for (const [k, v] of Object.entries(answers)) {
                    if (existing.answers[k] !== v) editedFields[k] = { before: existing.answers[k] ?? null, after: v };
                    existing.answers[k] = v;
                }
                existing.updatedAt = new Date().toISOString();
                if (Object.keys(editedFields).length > 0) {
                    existing.editHistory = existing.editHistory || [];
                    existing.editHistory.push({ editedAt: existing.updatedAt, fields: editedFields });
                }
                await container.item(id, tenant).replace(existing);
                context.log(`[回答修正] tenant=${tenant} id=${id} fields=${Object.keys(editedFields).join(',')}`);
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: { status: 'updated', editedFields: Object.keys(editedFields) } };
            }

            if (request.method === 'DELETE') {
                const id = url.searchParams.get('id');
                const tenant = url.searchParams.get('tenant');
                if (!id || !tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'id と tenant は必須です' } };
                // 論理削除（データは残し、削除済みの印を付ける）
                const delUser = await getTokenDoc(request.headers.get('x-admin-token'));
                await softDelete(container, id, tenant, delUser ? (delUser.userName || delUser.userEmail) : '');
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: { status: 'deleted' } };
            }

        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📊 【アクセスログ】取得
// ----------------------------------------------------
app.http('accesslog', {
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };

            const container = await getContainer();
            const url = new URL(request.url);
            const tenant = url.searchParams.get('tenant');

            let query = "SELECT TOP 200 * FROM c WHERE c.docType = 'access_log' ORDER BY c.createdAt DESC";
            let parameters = [];
            if (tenant) {
                query = "SELECT TOP 200 * FROM c WHERE c.docType = 'access_log' AND c.tenant = @tenant ORDER BY c.createdAt DESC";
                parameters = [{ name: "@tenant", value: tenant }];
            }
            const { resources } = await container.items.query({ query, parameters }).fetchAll();
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: resources };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📊 【回答数サマリー】個別カウント方式（GROUP BY非依存）
// ----------------------------------------------------
app.http('responsecounts', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };

            const body = await request.json().catch(() => ({}));
            const { tenant, surveyIds } = body;
            if (!tenant || !surveyIds || !surveyIds.length) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant と surveyIds は必須です' } };

            const container = await getContainer();
            const counts = {};
            surveyIds.forEach(id => counts[id] = 0);

            const { resources } = await container.items.query({
                query: "SELECT c.surveyId FROM c WHERE c.tenant = @tenant AND c.docType = 'survey_response' AND ARRAY_CONTAINS(@ids, c.surveyId) AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
                parameters: [{ name: "@tenant", value: tenant }, { name: "@ids", value: surveyIds }]
            }).fetchAll();

            resources.forEach(r => {
                if (counts[r.surveyId] !== undefined) counts[r.surveyId]++;
            });

            return { status: 200, headers: SECURITY_HEADERS, jsonBody: counts };
        } catch (e) {
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: {} };
        }
    }
});

// ----------------------------------------------------
// 🎨 【デザイン設定】テナント共通 & アンケートごと
// ----------------------------------------------------
app.http('tenantsettings', {
    methods: ['GET', 'POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const url = new URL(request.url);
            const container = await getContainer();

            if (request.method === 'GET') {
                const tenant = url.searchParams.get('tenant');
                const surveyId = url.searchParams.get('surveyId');
                if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };
                if (surveyId) {
                    try {
                        const { resource } = await container.item('design_' + surveyId, tenant).read();
                        if (resource) return { status: 200, headers: SECURITY_HEADERS, jsonBody: { ...resource, _source: 'survey' } };
                    } catch (e) {}
                }
                try {
                    const { resource } = await container.item('settings_' + tenant, tenant).read();
                    return { status: 200, headers: SECURITY_HEADERS, jsonBody: { ...(resource || {}), _source: 'tenant' } };
                } catch (e) {
                    return { status: 200, headers: SECURITY_HEADERS, jsonBody: { _source: 'none' } };
                }
            }

            if (request.method === 'POST') {
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
                const body = await request.json().catch(() => ({}));
                const { tenant, surveyId, logoBase64, logoName, headerColor, bgColor, bgType, privacyText, privacyLinkText, privacyLinkUrl, privacyTextColor, privacyBgColor } = body;
                if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };

                const id = surveyId ? 'design_' + surveyId : 'settings_' + tenant;
                const existing = await container.item(id, tenant).read().then(r => r.resource || {}).catch(() => ({}));
                const updated = {
                    ...existing,
                    id,
                    docType: surveyId ? 'survey_design' : 'tenant_settings',
                    tenant,
                    logoBase64: logoBase64 !== undefined ? logoBase64 : (existing.logoBase64 || ''),
                    logoName: logoName !== undefined ? logoName : (existing.logoName || ''),
                    headerColor: headerColor !== undefined ? headerColor : (existing.headerColor || ''),
                    bgColor: bgColor !== undefined ? bgColor : (existing.bgColor || ''),
                    bgType: bgType !== undefined ? bgType : (existing.bgType || 'solid'),
                    privacyText: privacyText !== undefined ? privacyText : (existing.privacyText || ''),
                    privacyLinkText: privacyLinkText !== undefined ? privacyLinkText : (existing.privacyLinkText || ''),
                    privacyLinkUrl: privacyLinkUrl !== undefined ? privacyLinkUrl : (existing.privacyLinkUrl || ''),
                    privacyTextColor: privacyTextColor !== undefined ? privacyTextColor : (existing.privacyTextColor || ''),
                    privacyBgColor: privacyBgColor !== undefined ? privacyBgColor : (existing.privacyBgColor || ''),
                    updatedAt: new Date().toISOString()
                };
                await container.items.upsert(updated);
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: updated };
            }
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 🔮 【診断】CRUD（複数診断対応）
// ----------------------------------------------------
app.http('diagnosislist', {
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            const url = new URL(request.url);
            const tenant = url.searchParams.get('tenant');
            if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };
            const container = await getContainer();
            const { resources } = await container.items.query({
                query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.docType = 'diagnosis' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false) ORDER BY c.updatedAt DESC",
                parameters: [{ name: "@tenant", value: tenant }]
            }).fetchAll();
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: resources };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

app.http('diagnosis', {
    methods: ['GET', 'POST', 'DELETE'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const url = new URL(request.url);
            const container = await getContainer();

            if (request.method === 'GET') {
                const tenant = url.searchParams.get('tenant');
                const diagId = url.searchParams.get('diagId') || url.searchParams.get('id');
                if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };
                if (diagId) {
                    try {
                        const { resource } = await container.item(diagId, tenant).read();
                        return { status: 200, headers: SECURITY_HEADERS, jsonBody: resource || {} };
                    } catch (e) {
                        return { status: 200, headers: SECURITY_HEADERS, jsonBody: {} };
                    }
                }
                try {
                    const { resources } = await container.items.query({
                        query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.docType = 'diagnosis' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false) ORDER BY c.updatedAt DESC OFFSET 0 LIMIT 1",
                        parameters: [{ name: "@tenant", value: tenant }]
                    }).fetchAll();
                    return { status: 200, headers: SECURITY_HEADERS, jsonBody: resources[0] || { questions: [], results: {} } };
                } catch (e) {
                    return { status: 200, headers: SECURITY_HEADERS, jsonBody: { questions: [], results: {} } };
                }
            }

            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };

            if (request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const { tenant, diagId, questions, results, title, description } = body;
                if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };
                const id = diagId || ('diag_' + crypto.randomUUID());
                const updated = {
                    ...body,
                    id, diagId: id,
                    docType: 'diagnosis',
                    tenant,
                    title: title || '',
                    description: description || '',
                    questions: questions || [],
                    results: results || {},
                    updatedAt: new Date().toISOString()
                };
                await container.items.upsert(updated);
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: updated };
            }

            if (request.method === 'DELETE') {
                const id = url.searchParams.get('id') || url.searchParams.get('diagId');
                const tenant = url.searchParams.get('tenant');
                if (!id || !tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'id と tenant は必須です' } };
                // 論理削除（データは残し、削除済みの印を付ける）
                const delUser = await getTokenDoc(request.headers.get('x-admin-token'));
                await softDelete(container, id, tenant, delUser ? (delUser.userName || delUser.userEmail) : '');
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: { status: 'deleted' } };
            }

        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📊 【診断結果ログ】
// ----------------------------------------------------
app.http('diagnosislog', {
    methods: ['POST', 'GET'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const container = await getContainer();
            if (request.method === 'POST') {
                const body = await request.json().catch(() => ({}));
                const { tenant, resultKey, resultTitle, diagTitle, diagId: logDiagId, answers } = body;
                if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };

                // AI提案生成（診断設定でONの場合のみ）＋ 結果内容のスナップショット保存
                let aiSuggestion = null;
                let resultSnapshot = null;
                if (logDiagId) {
                    try {
                        const { resource: diagDef } = await container.item(logDiagId, tenant).read();
                        if (diagDef) {
                            const r = (diagDef.results || {})[resultKey];
                            if (r) {
                                resultSnapshot = {
                                    title: r.title || resultTitle || '',
                                    course: r.course || '',
                                    description: r.description || '',
                                    imageBase64: r.imageBase64 || ''
                                };
                            }
                            if (diagDef.aiSuggestionEnabled) {
                                aiSuggestion = await generateDiagnosisAiSuggestion(diagDef, resultTitle, answers);
                            }
                        }
                    } catch (e) {
                        context.log(`[診断AI提案エラー] tenant=${tenant} diagId=${logDiagId} error=${e.message}`);
                    }
                }

                const logDoc = {
                    id: crypto.randomUUID(),
                    docType: 'diagnosis_log',
                    tenant, resultKey, resultTitle,
                    diagTitle: diagTitle || '',
                    diagId: logDiagId || '',
                    answers: answers || [],
                    createdAt: new Date().toISOString()
                };
                if (resultSnapshot) logDoc.resultSnapshot = resultSnapshot;
                if (aiSuggestion) logDoc.aiSuggestion = aiSuggestion;

                await container.items.create(logDoc);
                return { status: 201, headers: SECURITY_HEADERS, jsonBody: { status: 'ok', aiSuggestion: aiSuggestion || null } };
            }
            if (request.method === 'GET') {
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
                const url = new URL(request.url);
                const tenant = url.searchParams.get('tenant');
                if (!tenant) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant は必須です' } };
                const { resources } = await container.items.query({
                    query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.docType = 'diagnosis_log' ORDER BY c.createdAt DESC OFFSET 0 LIMIT 500",
                    parameters: [{ name: "@tenant", value: tenant }]
                }).fetchAll();
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: resources };
            }
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});


// ----------------------------------------------------
// 📨 【メール送信ログ】取得
// ----------------------------------------------------
app.http('emaillog', {
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return secureJson({ error: '認証が必要です' }, 401);

            const url = new URL(request.url);
            const tenant = url.searchParams.get('tenant');
            const surveyId = url.searchParams.get('surveyId');
            if (!tenant) return secureJson({ error: 'tenant は必須です' }, 400);

            const container = await getContainer();
            let query, parameters;
            if (surveyId) {
                query = "SELECT TOP 200 * FROM c WHERE c.tenant = @tenant AND c.surveyId = @surveyId AND c.docType = 'email_log' ORDER BY c.createdAt DESC";
                parameters = [{ name: "@tenant", value: tenant }, { name: "@surveyId", value: surveyId }];
            } else {
                query = "SELECT TOP 200 * FROM c WHERE c.tenant = @tenant AND c.docType = 'email_log' ORDER BY c.createdAt DESC";
                parameters = [{ name: "@tenant", value: tenant }];
            }
            const { resources } = await container.items.query({ query, parameters }).fetchAll();
            return secureJson(resources);
        } catch (e) {
            return secureJson({ error: e.message }, 500);
        }
    }
});

// ----------------------------------------------------
// 📧 【メール設定】テナント×アンケート種別ごと
// ----------------------------------------------------
app.http('emailsettings', {
    methods: ['GET', 'POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const url = new URL(request.url);
            const container = await getContainer();

            if (request.method === 'GET') {
                const tenant = url.searchParams.get('tenant');
                const surveyId = url.searchParams.get('surveyId');
                if (!tenant) return secureJson({ error: 'tenant は必須です' }, 400);

                const id = surveyId ? 'emailsettings_' + surveyId : 'emailsettings_tenant_' + tenant;
                try {
                    const { resource } = await container.item(id, tenant).read();
                    return secureJson(resource || { emailEnabled: false });
                } catch (e) {
                    return secureJson({ emailEnabled: false });
                }
            }

            if (request.method === 'POST') {
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return secureJson({ error: '認証が必要です' }, 401);

                const body = await request.json().catch(() => ({}));
                const { tenant, surveyId, emailEnabled, subject, bodyText, senderName } = body;
                if (!tenant) return secureJson({ error: 'tenant は必須です' }, 400);

                const id = surveyId ? 'emailsettings_' + surveyId : 'emailsettings_tenant_' + tenant;
                const existing = await container.item(id, tenant).read()
                    .then(r => r.resource || {}).catch(() => ({}));

                const updated = {
                    ...existing,
                    id,
                    docType: 'email_settings',
                    tenant,
                    surveyId: surveyId || null,
                    emailEnabled: emailEnabled !== undefined ? emailEnabled : (existing.emailEnabled || false),
                    subject: subject !== undefined ? subject : (existing.subject || ''),
                    bodyText: bodyText !== undefined ? bodyText : (existing.bodyText || ''),
                    senderName: senderName !== undefined ? senderName : (existing.senderName || ''),
                    updatedAt: new Date().toISOString()
                };
                await container.items.upsert(updated);
                return secureJson(updated);
            }
        } catch (e) {
            return secureJson({ error: e.message }, 500);
        }
    }
});

// ----------------------------------------------------
// 📅 【定期レポート設定】GET / POST
// ----------------------------------------------------
app.http('reportsettings', {
    methods: ['GET', 'POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const url = new URL(request.url);
            const container = await getContainer();

            if (request.method === 'GET') {
                const tenant = url.searchParams.get('tenant');
                if (!tenant) return secureJson({ error: 'tenant は必須です' }, 400);
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return secureJson({ error: '認証が必要です' }, 401);
                const id = 'reportsettings_' + tenant;
                try {
                    const { resource } = await container.item(id, tenant).read();
                    return secureJson(resource || { enabled: false, recipients: [], surveyIds: [], dayOfWeek: '1', hour: '9' });
                } catch (e) {
                    return secureJson({ enabled: false, recipients: [], surveyIds: [], dayOfWeek: '1', hour: '9' });
                }
            }

            if (request.method === 'POST') {
                const token = request.headers.get('x-admin-token');
                if (!await verifyToken(token)) return secureJson({ error: '認証が必要です' }, 401);
                const body = await request.json().catch(() => ({}));
                const { tenant, enabled, recipients, surveyIds, dayOfWeek, hour } = body;
                if (!tenant) return secureJson({ error: 'tenant は必須です' }, 400);
                const id = 'reportsettings_' + tenant;
                const existing = await container.item(id, tenant).read()
                    .then(r => r.resource || {}).catch(() => ({}));
                const updated = {
                    ...existing, id,
                    docType: 'report_settings',
                    tenant,
                    enabled: enabled !== undefined ? enabled : (existing.enabled || false),
                    recipients: recipients !== undefined ? recipients : (existing.recipients || []),
                    surveyIds: surveyIds !== undefined ? surveyIds : (existing.surveyIds || []),
                    dayOfWeek: dayOfWeek !== undefined ? dayOfWeek : (existing.dayOfWeek || '1'),
                    hour: hour !== undefined ? hour : (existing.hour || '9'),
                    rangeMode: body.rangeMode !== undefined ? body.rangeMode : (existing.rangeMode || 'all'),
                    rangeDays: body.rangeDays !== undefined ? parseInt(body.rangeDays) : (existing.rangeDays || 7),
                    updatedAt: new Date().toISOString()
                };
                await container.items.upsert(updated);
                return secureJson(updated);
            }
        } catch (e) {
            return secureJson({ error: e.message }, 500);
        }
    }
});

// ----------------------------------------------------
// 📊 【グループ全体統計】全テナント回答数サマリー
// ----------------------------------------------------
app.http('groupstats', {
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return secureJson({ error: '認証が必要です' }, 401);
            const url = new URL(request.url);
            const days = parseInt(url.searchParams.get('days') || '30');
            const container = await getContainer();

            const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
            const tenants = ['herbelle', 'diana', 'dstylehd'];
            const result = {};

            for (const tenant of tenants) {
                // アンケート定義取得
                const { resources: surveys } = await container.items.query({
                    query: "SELECT c.id, c.title, c.active FROM c WHERE c.tenant = @tenant AND c.docType = 'survey_definition' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false) ORDER BY c.createdAt DESC",
                    parameters: [{ name: "@tenant", value: tenant }]
                }).fetchAll();

                // 回答数取得
                const { resources: responses } = await container.items.query({
                    query: "SELECT c.surveyId FROM c WHERE c.tenant = @tenant AND c.docType = 'survey_response' AND c.createdAt >= @since AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
                    parameters: [{ name: "@tenant", value: tenant }, { name: "@since", value: since }]
                }).fetchAll();

                const countMap = {};
                responses.forEach(r => { countMap[r.surveyId] = (countMap[r.surveyId] || 0) + 1; });

                result[tenant] = {
                    surveys: surveys.map(s => ({
                        id: s.id, title: s.title, active: s.active,
                        count: countMap[s.id] || 0
                    })),
                    total: responses.length
                };
            }
            return secureJson(result);
        } catch (e) {
            return secureJson({ error: e.message }, 500);
        }
    }
});

// ----------------------------------------------------
// ⏰ 【タイマー】定期CSVレポート送信（毎時0分起動）
// ----------------------------------------------------
app.timer('sendScheduledReports', {
    schedule: '0 0 * * * *',  // 毎時0分に起動し、対象テナントを確認して送信
    handler: async (myTimer, context) => {
        try {
            const container = await getContainer();
            // JST時刻を取得
            const nowJst = new Date(Date.now() + 9 * 60 * 60 * 1000);
            const currentHour = nowJst.getUTCHours().toString();
            const currentDow  = nowJst.getUTCDay().toString(); // 0=日,1=月...6=土

            // 全テナントのレポート設定を取得
            const { resources: allSettings } = await container.items.query({
                query: "SELECT * FROM c WHERE c.docType = 'report_settings' AND c.enabled = true"
            }).fetchAll();

            for (const setting of allSettings) {
                // 曜日・時刻チェック（'7'=毎日）
                const dowMatch = setting.dayOfWeek === '7' || setting.dayOfWeek === currentDow;
                const hourMatch = setting.hour === currentHour;
                if (!dowMatch || !hourMatch) continue;
                if (!setting.recipients || setting.recipients.length === 0) continue;

                const tenant = setting.tenant;
                context.log(`[定期レポート] 送信開始 tenant=${tenant}`);

                try {
                    // ── 診断ログレポート（herbelle_diagテナント専用）──────────
                    if (tenant === 'herbelle_diag') {
                        // 送信範囲に応じてクエリを切り替え
                        const diagRangeMode = setting.rangeMode || 'all';
                        const diagRangeDays = parseInt(setting.rangeDays) || 7;
                        let diagQuery, diagParams;
                        if (diagRangeMode === 'days') {
                            const diagSince = new Date(Date.now() - diagRangeDays * 24 * 60 * 60 * 1000).toISOString();
                            diagQuery = "SELECT * FROM c WHERE c.tenant = 'herbelle' AND c.docType = 'diagnosis_log' AND c.createdAt >= @since ORDER BY c.createdAt DESC";
                            diagParams = [{ name: "@since", value: diagSince }];
                        } else {
                            diagQuery = "SELECT * FROM c WHERE c.tenant = 'herbelle' AND c.docType = 'diagnosis_log' ORDER BY c.createdAt DESC";
                            diagParams = [];
                        }
                        const { resources: diagLogs } = await container.items.query({
                            query: diagQuery, parameters: diagParams
                        }).fetchAll();

                        if (diagLogs.length === 0) {
                            context.log(`[定期レポート] 診断ログなし スキップ`);
                            continue;
                        }

                        const header = ['受診日時', '診断名', '結果タイプ'].join(',');
                        const rows = diagLogs.map(l => {
                            const date = new Date(l.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
                            return ['"' + date + '"',
                                '"' + (l.diagTitle || '—').replace(/"/g, '""') + '"',
                                '"' + (l.resultTitle || '—').replace(/"/g, '""') + '"'].join(',');
                        });
                        const csvContent = '\uFEFF' + header + '\n' + rows.join('\n');
                        const csvBase64 = Buffer.from(csvContent, 'utf-8').toString('base64');
                        const dateStr = nowJst.toISOString().slice(0, 10);
                        const diagRangeLabel = (setting.rangeMode === 'days') ? `直近${setting.rangeDays || 7}日分` : '全件';
                        const subject = `[Herbelle] 診断ログレポート ${dateStr}（${diagRangeLabel}・${diagLogs.length}件）`;

                        const connectionString = process.env.COMMUNICATION_CONNECTION_STRING;
                        const senderAddress = process.env.EMAIL_SENDER_ADDRESS;
                        if (!connectionString || !senderAddress) continue;
                        const { EmailClient: EC } = require('@azure/communication-email');
                        const emailClient2 = new EC(connectionString);

                        for (const recipient of setting.recipients) {
                            if (!recipient || !recipient.trim()) continue;
                            try {
                                const poller = await emailClient2.beginSend({
                                    senderAddress,
                                    content: { subject, plainText: `Herbelle の診断ログレポートをお送りします。\n\n総件数：${diagLogs.length}件\n\n添付のCSVファイルをご確認ください。` },
                                    recipients: { to: [{ address: recipient.trim() }] },
                                    attachments: [{ name: `herbelle_diagnosis_log_${dateStr}.csv`, contentType: 'text/csv', contentInBase64: csvBase64 }]
                                });
                                await poller.pollUntilDone();
                                context.log(`[診断レポート] 送信成功 to=${recipient.trim()}`);
                                await container.items.create({
                                    id: crypto.randomUUID(), docType: 'email_log', tenant: 'herbelle',
                                    surveyId: 'diag_report', toAddress: recipient.trim(), subject,
                                    senderName: 'システム定期レポート', success: true, skipped: false, error: null,
                                    createdAt: new Date().toISOString()
                                }).catch(() => {});
                            } catch (e) {
                                context.log(`[診断レポート] 送信失敗 to=${recipient} error=${e.message}`);
                            }
                        }
                        continue; // 通常のアンケートCSV処理はスキップ
                    }
                    // ────────────────────────────────────────────────────────

                    // 対象アンケートの回答を取得してCSV生成
                    let surveyIds = setting.surveyIds || [];

                    // surveyIds が空 or ['all'] なら全アンケートを対象に
                    if (surveyIds.length === 0 || surveyIds[0] === 'all') {
                        const { resources: surveys } = await container.items.query({
                            query: "SELECT c.id FROM c WHERE c.tenant = @tenant AND c.docType = 'survey_definition' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
                            parameters: [{ name: "@tenant", value: tenant }]
                        }).fetchAll();
                        surveyIds = surveys.map(s => s.id);
                    }

                    // 全アンケートの定義と回答を取得
                    const csvSections = [];
                    let totalCount = 0;
                    for (const surveyId of surveyIds) {
                        let surveyTitle = surveyId;
                        try {
                            const { resource: surveyDef } = await container.item(surveyId, tenant).read();
                            if (surveyDef) surveyTitle = surveyDef.title || surveyId;
                        } catch (e) {}

                        // 送信範囲に応じてクエリを切り替え
                        const rangeMode = setting.rangeMode || 'all';
                        const rangeDays = parseInt(setting.rangeDays) || 7;
                        let responseQuery, responseParams;
                        if (rangeMode === 'days') {
                            const since = new Date(Date.now() - rangeDays * 24 * 60 * 60 * 1000).toISOString();
                            responseQuery = "SELECT * FROM c WHERE c.tenant = @tenant AND c.surveyId = @sid AND c.docType = 'survey_response' AND c.createdAt >= @since ORDER BY c.createdAt DESC";
                            responseParams = [{ name: "@tenant", value: tenant }, { name: "@sid", value: surveyId }, { name: "@since", value: since }];
                        } else {
                            responseQuery = "SELECT * FROM c WHERE c.tenant = @tenant AND c.surveyId = @sid AND c.docType = 'survey_response' ORDER BY c.createdAt DESC";
                            responseParams = [{ name: "@tenant", value: tenant }, { name: "@sid", value: surveyId }];
                        }
                        const { resources: responses } = await container.items.query({
                            query: responseQuery, parameters: responseParams
                        }).fetchAll();

                        if (responses.length === 0) continue;
                        totalCount += responses.length;

                        // CSV変換（質問ラベルをヘッダーに使用）
                        const allKeys = new Set();
                        responses.forEach(r => Object.keys(r.answers || {}).forEach(k => allKeys.add(k)));
                        const keys = Array.from(allKeys);

                        // アンケート定義から質問IDとラベルのマップを作成
                        let labelMap = {};
                        try {
                            const { resource: surveyDef } = await container.item(surveyId, tenant).read();
                            if (surveyDef && surveyDef.questions) {
                                surveyDef.questions.forEach(q => { labelMap[q.id] = q.label || q.id; });
                            }
                        } catch (e) {}

                        // ヘッダーは質問ラベル（定義にないIDは「削除済み質問N」として表示）
                        let unknownCount = 0;
                        const headerLabels = keys.map(k => {
                            if (labelMap[k]) return '"' + labelMap[k].replace(/"/g, '""') + '"';
                            unknownCount++;
                            return '"削除済み質問' + unknownCount + '"';
                        });
                        const header = ['回答日時', ...headerLabels].join(',');
                        const rows = responses.map(r => {
                            const date = new Date(r.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
                            const vals = keys.map(k => {
                                const v = (r.answers || {})[k] || '';
                                return '"' + String(v).replace(/"/g, '""') + '"';
                            });
                            return ['"' + date + '"', ...vals].join(',');
                        });
                        csvSections.push(`【${surveyTitle}】\n${header}\n${rows.join('\n')}`);
                    }

                    if (csvSections.length === 0) {
                        context.log(`[定期レポート] 回答なし tenant=${tenant} スキップ`);
                        continue;
                    }

                    const csvContent = '\uFEFF' + csvSections.join('\n\n'); // BOM付きUTF-8
                    const csvBase64 = Buffer.from(csvContent, 'utf-8').toString('base64');

                    const dateStr = nowJst.toISOString().slice(0, 10);
                    const tenantLabel = { herbelle: 'Herbelle', diana: 'Diana', dstylehd: 'DstyleHD' }[tenant] || tenant;
                    const rangeLabel = (setting.rangeMode === 'days') ? `直近${setting.rangeDays || 7}日分` : '全件';
                    const subject = `[${tenantLabel}] アンケート回答レポート ${dateStr}（${rangeLabel}・${totalCount}件）`;

                    // 送信先ごとにメール送信
                    const connectionString = process.env.COMMUNICATION_CONNECTION_STRING;
                    const senderAddress = process.env.EMAIL_SENDER_ADDRESS;
                    if (!connectionString || !senderAddress) {
                        context.log('[定期レポート] 環境変数未設定 スキップ');
                        continue;
                    }
                    const { EmailClient } = require('@azure/communication-email');
                    const emailClient = new EmailClient(connectionString);

                    for (const recipient of setting.recipients) {
                        if (!recipient || !recipient.trim()) continue;
                        try {
                            const message = {
                                senderAddress,
                                content: {
                                    subject,
                                    plainText: `${tenantLabel} のアンケート回答レポートをお送りします。\n\n対象期間：${dateStr} 時点の全回答\n総回答数：${totalCount}件\n\n添付のCSVファイルをご確認ください。`,
                                },
                                recipients: { to: [{ address: recipient.trim() }] },
                                attachments: [{
                                    name: `${tenantLabel}_report_${dateStr}.csv`,
                                    contentType: 'text/csv',
                                    contentInBase64: csvBase64
                                }]
                            };
                            const poller = await emailClient.beginSend(message);
                            await poller.pollUntilDone();
                            context.log(`[定期レポート] 送信成功 tenant=${tenant} to=${recipient.trim()}`);
                            // 送信ログ記録
                            await container.items.create({
                                id: crypto.randomUUID(),
                                docType: 'email_log',
                                tenant,
                                surveyId: 'report',
                                toAddress: recipient.trim(),
                                subject,
                                senderName: 'システム定期レポート',
                                success: true,
                                skipped: false,
                                error: null,
                                createdAt: new Date().toISOString()
                            }).catch(() => {});
                        } catch (e) {
                            context.log(`[定期レポート] 送信失敗 to=${recipient} error=${e.message}`);
                            await container.items.create({
                                id: crypto.randomUUID(),
                                docType: 'email_log',
                                tenant,
                                surveyId: 'report',
                                toAddress: recipient.trim(),
                                subject,
                                senderName: 'システム定期レポート',
                                success: false,
                                skipped: false,
                                error: e.message,
                                createdAt: new Date().toISOString()
                            }).catch(() => {});
                        }
                    }
                } catch (e) {
                    context.log(`[定期レポート] エラー tenant=${tenant} error=${e.message}`);
                }
            }
        } catch (e) {
            context.log('[定期レポート タイマーエラー] ' + e.message);
        }
    }
});

// ----------------------------------------------------
// 📧 【一斉メール送信】POST /api/bulkmail
// ----------------------------------------------------
app.http('bulkmail', {
    methods: ['GET', 'POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return secureJson({ error: '認証が必要です' }, 401);

            const url = new URL(request.url);
            const container = await getContainer();

            // GET: 予約メール一覧取得
            if (request.method === 'GET') {
                const tenant = url.searchParams.get('tenant');
                if (!tenant) return secureJson({ error: 'tenant は必須です' }, 400);
                const { resources } = await container.items.query({
                    query: "SELECT * FROM c WHERE c.docType = 'scheduled_mail' AND c.tenant = @tenant AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false) ORDER BY c.scheduledAt ASC",
                    parameters: [{ name: "@tenant", value: tenant }]
                }).fetchAll();
                return secureJson(resources);
            }

            // POST: 送信 or 予約保存
            const body = await request.json().catch(() => ({}));
            const { tenant, surveyId, toAddresses, subject, bodyText, scheduleMode, scheduledAt } = body;
            if (!tenant || !toAddresses?.length || !subject || !bodyText) {
                return secureJson({ error: 'tenant, toAddresses, subject, bodyText は必須です' }, 400);
            }

            // 予約送信の場合はCosmosDBに保存
            if (scheduleMode === 'scheduled' && scheduledAt) {
                await container.items.create({
                    id: crypto.randomUUID(),
                    docType: 'scheduled_mail',
                    tenant, surveyId: surveyId || '',
                    toAddresses, subject, bodyText,
                    scheduledAt,
                    status: 'pending',
                    createdAt: new Date().toISOString()
                });
                return secureJson({ status: 'scheduled', count: toAddresses.length });
            }

            // 即時送信
            const connectionString = process.env.COMMUNICATION_CONNECTION_STRING;
            const senderAddress = process.env.EMAIL_SENDER_ADDRESS;
            if (!connectionString || !senderAddress) {
                return secureJson({ error: 'メール設定が未構成です' }, 500);
            }
            const { EmailClient } = require('@azure/communication-email');
            const emailClient = new EmailClient(connectionString);
            let successCount = 0, failCount = 0;
            for (const toAddress of toAddresses) {
                if (!toAddress?.trim()) continue;
                try {
                    const poller = await emailClient.beginSend({
                        senderAddress,
                        content: { subject, plainText: bodyText },
                        recipients: { to: [{ address: toAddress.trim() }] }
                    });
                    await poller.pollUntilDone();
                    successCount++;
                    // ログ記録
                    await container.items.create({
                        id: crypto.randomUUID(), docType: 'email_log', tenant,
                        surveyId: surveyId || 'bulk', toAddress: toAddress.trim(),
                        subject, senderName: '一斉メール送信', success: true,
                        skipped: false, error: null, createdAt: new Date().toISOString()
                    }).catch(() => {});
                } catch (e) {
                    failCount++;
                    await container.items.create({
                        id: crypto.randomUUID(), docType: 'email_log', tenant,
                        surveyId: surveyId || 'bulk', toAddress: toAddress.trim(),
                        subject, senderName: '一斉メール送信', success: false,
                        skipped: false, error: e.message, createdAt: new Date().toISOString()
                    }).catch(() => {});
                    context.log(`[一斉送信失敗] to=${toAddress} error=${e.message}`);
                }
            }
            return secureJson({ status: 'ok', successCount, failCount });
        } catch (e) {
            return secureJson({ error: e.message }, 500);
        }
    }
});

// ----------------------------------------------------
// 📧 【予約メール削除】DELETE /api/bulkmail
// ----------------------------------------------------
app.http('bulkmailDelete', {
    methods: ['DELETE'],
    authLevel: 'anonymous',
    route: 'bulkmail/{id}',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return secureJson({ error: '認証が必要です' }, 401);
            const id = request.params.id;
            const container = await getContainer();
            // パーティションキーを特定するためにまず取得
            const { resources } = await container.items.query({
                query: "SELECT * FROM c WHERE c.id = @id AND c.docType = 'scheduled_mail' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
                parameters: [{ name: "@id", value: id }]
            }).fetchAll();
            if (resources.length === 0) return secureJson({ error: '見つかりません' }, 404);
            // 論理削除（データは残し、削除済みの印を付ける）
            const delUser2 = await getTokenDoc(request.headers.get('x-admin-token'));
            await softDelete(container, id, resources[0].tenant, delUser2 ? (delUser2.userName || delUser2.userEmail) : '');
            return secureJson({ status: 'deleted' });
        } catch (e) {
            return secureJson({ error: e.message }, 500);
        }
    }
});

// ----------------------------------------------------
// ⏰ 【タイマー】予約メール送信（毎分チェック）
// ----------------------------------------------------
app.timer('sendScheduledMails', {
    schedule: '0 * * * * *',  // 毎分起動
    handler: async (myTimer, context) => {
        try {
            const container = await getContainer();
            const nowIso = new Date().toISOString();
            // 送信時刻を過ぎた pending の予約を取得
            const { resources: pendingMails } = await container.items.query({
                query: "SELECT * FROM c WHERE c.docType = 'scheduled_mail' AND c.status = 'pending' AND c.scheduledAt <= @now AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
                parameters: [{ name: "@now", value: nowIso }]
            }).fetchAll();

            if (pendingMails.length === 0) return;

            const connectionString = process.env.COMMUNICATION_CONNECTION_STRING;
            const senderAddress = process.env.EMAIL_SENDER_ADDRESS;
            if (!connectionString || !senderAddress) return;
            const { EmailClient } = require('@azure/communication-email');
            const emailClient = new EmailClient(connectionString);

            for (const mail of pendingMails) {
                // statusをprocessingに更新（二重送信防止）
                await container.items.upsert({ ...mail, status: 'processing' });
                let successCount = 0, failCount = 0;
                for (const toAddress of (mail.toAddresses || [])) {
                    if (!toAddress?.trim()) continue;
                    try {
                        const poller = await emailClient.beginSend({
                            senderAddress,
                            content: { subject: mail.subject, plainText: mail.bodyText },
                            recipients: { to: [{ address: toAddress.trim() }] }
                        });
                        await poller.pollUntilDone();
                        successCount++;
                        await container.items.create({
                            id: crypto.randomUUID(), docType: 'email_log', tenant: mail.tenant,
                            surveyId: mail.surveyId || 'bulk', toAddress: toAddress.trim(),
                            subject: mail.subject, senderName: '予約メール送信', success: true,
                            skipped: false, error: null, createdAt: new Date().toISOString()
                        }).catch(() => {});
                    } catch (e) {
                        failCount++;
                        context.log(`[予約送信失敗] to=${toAddress} error=${e.message}`);
                    }
                }
                // statusをdoneに更新
                await container.items.upsert({ ...mail, status: 'done', sentAt: new Date().toISOString(), successCount, failCount });
                context.log(`[予約送信完了] id=${mail.id} success=${successCount} fail=${failCount}`);
            }
        } catch (e) {
            context.log('[予約送信タイマーエラー] ' + e.message);
        }
    }
});


// ----------------------------------------------------
// ⏱ 【PostgreSQL keepalive】3分おきにDB接続を維持（NATゲートウェイTCPタイムアウト10分対策）
// NATゲートウェイのTCPセッション(4分タイムアウト)対策
// ----------------------------------------------------
app.timer('pgKeepAlive', {
    schedule: '0 */3 * * * *',  // 3分おき
    handler: async (myTimer, context) => {
        if (!process.env.PG_HOST) return;
        try {
            const pool = getPgPool();
            const client = await pool.connect();
            await client.query('SELECT 1');
            client.release();
            context.log('[pgKeepAlive] DB接続維持 OK');
        } catch (e) {
            context.log('[pgKeepAlive] DB接続維持 失敗: ' + e.message);
            pgPool = null; // 次回リクエスト時に再生成
        }
    }
});

// ----------------------------------------------------
// ⏰ 【タイマー】期限切れトークンの自動削除（毎日深夜2時）
// ----------------------------------------------------
app.timer('cleanupExpiredTokens', {
    schedule: '0 0 2 * * *',
    handler: async (myTimer, context) => {
        try {
            const container = await getContainer();
            const now = new Date().toISOString();
            const { resources } = await container.items.query({
                query: "SELECT c.id FROM c WHERE c.docType = 'auth_token' AND c.expiresAt < @now",
                parameters: [{ name: "@now", value: now }]
            }).fetchAll();
            let deleted = 0;
            for (const item of resources) {
                await container.item(item.id, 'auth_token').delete().catch(() => {});
                deleted++;
            }
            context.log(`期限切れトークン削除完了: ${deleted}件`);
        } catch (e) {
            context.log('トークン削除エラー: ' + e.message);
        }
    }
});
// ----------------------------------------------------
// 🔐 【Entra ID認証】MSALトークンでAPIトークン発行
// ----------------------------------------------------
app.http('msalauth', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const reqBody = await request.json();
            const { idToken, tenant, accessToken } = reqBody;
            if (!idToken || !tenant) {
                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'idToken と tenant は必須です' } };
            }
            const parts = idToken.split('.');
            if (parts.length !== 3) {
                return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '無効なトークン形式' } };
            }
            const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
            const TENANT_ID = '2648ac1f-8786-40fb-80f8-14bd84511449';
            const CLIENT_ID = '1f4f2ade-4eeb-4f65-8fbd-394378a63518';
            const validIssuer = payload.iss && (
                payload.iss === `https://login.microsoftonline.com/${TENANT_ID}/v2.0` ||
                payload.iss === `https://sts.windows.net/${TENANT_ID}/`
            );
            const validAudience = payload.aud === CLIENT_ID;
            const notExpired = payload.exp && payload.exp * 1000 > Date.now();
            if (!validIssuer || !validAudience || !notExpired) {
                // 不正アクセスをログに記録
                try {
                    const container = await getContainer();
                    await container.items.create({
                        id: crypto.randomUUID(),
                        docType: 'access_log',
                        tenant,
                        result: 'failure',
                        ip: request.headers.get('x-forwarded-for') || 'unknown',
                        userName: 'unknown（トークン検証失敗）',
                        userEmail: 'unknown',
                        createdAt: new Date().toISOString()
                    }).catch(() => {});
                } catch(e) {}
                return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: 'トークンの検証に失敗しました' } };
            }
            // ===== Graph APIでグループ取得してアクセス制御 =====
            const GROUP_DELIGHT    = '6e4af16e-cfe1-49a6-968e-05b8cef847d8'; // ディライトテクノロジーズ事業部
            const GROUP_DIANA      = '560396ae-5774-4b3e-b451-9602d140f921'; // 株式会社ダイアナ
            const GROUP_ZENSYA     = '84b52c84-a162-43e0-a4be-30bc13ff36b0'; // 全社連絡用
            const GROUP_DSTYLE_LAB = '22b1fe31-87e4-4dc2-9387-d98688477ac1'; // Dstyle総合研究所

            const ALLOWED_GROUPS = {
                portal:    [GROUP_DELIGHT],
                herbelle:  [GROUP_DELIGHT, GROUP_DSTYLE_LAB],
                diana:     [GROUP_DELIGHT, GROUP_DIANA, GROUP_ZENSYA],
                dstylehd:  [GROUP_DELIGHT, GROUP_ZENSYA],
            };

            // フロントから送られたaccessTokenでGraph APIを呼びグループ取得
            let userGroups = [];
            if (accessToken) {
                try {
                    const graphRes = await fetch('https://graph.microsoft.com/v1.0/me/memberOf?$select=id', {
                        headers: { 'Authorization': 'Bearer ' + accessToken }
                    });
                    if (graphRes.ok) {
                        const graphData = await graphRes.json();
                        userGroups = (graphData.value || []).map(g => g.id);
                    }
                } catch(e) { context.log('Graph API error:', e.message); }
            }

            const allowedForTenant = ALLOWED_GROUPS[tenant] || [GROUP_DELIGHT];
            const hasAccess = allowedForTenant.some(g => userGroups.includes(g));

            if (!hasAccess) {
                // アクセス拒否をログに記録
                const container2 = await getContainer();
                const userName2 = payload.name || payload.preferred_username || 'unknown';
                await container2.items.create({
                    id: crypto.randomUUID(),
                    docType: 'access_log',
                    tenant,
                    result: 'forbidden',
                    ip: request.headers.get('x-forwarded-for') || 'unknown',
                    userName: userName2,
                    userEmail: payload.preferred_username || 'unknown',
                    createdAt: new Date().toISOString()
                }).catch(() => {});
                return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'このダッシュボードへのアクセス権限がありません' } };
            }

            const userName = payload.name || payload.preferred_username || payload.upn || 'unknown';
            const userEmail = payload.preferred_username || payload.upn || payload.email || 'unknown';
            const token = await issueToken('auth_token', { userName, userEmail });
            const container = await getContainer();
            await container.items.create({
                id: crypto.randomUUID(),
                docType: 'access_log',
                tenant,
                result: 'success',
                ip: request.headers.get('x-forwarded-for') || 'unknown',
                userName,
                userEmail,
                createdAt: new Date().toISOString()
            }).catch(() => {});
            // portal: ポータルに入れる人か（各画面にポータルへ戻るリンクを出すかの判定に使う）
            const portal = ALLOWED_GROUPS.portal.some(g => userGroups.includes(g));
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: { token, portal } };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});
// ====================================================
// 👑 【チーフ用コンテスト閲覧】認証・データ取得
// ====================================================

// --- 認証に関わる定数（Entra 側の設定と一致させる）---
const CHIEF_TENANT_ID  = 'ac36e29b-c866-49d3-9391-510bb3e88891'; // DIANA-SALON（外部IDテナント）
const CHIEF_CLIENT_ID  = '5503ac94-f3bf-42fa-8074-27557ca61ae1'; // DstyleSurvey-Chief-SPA
const DSH_TENANT_ID    = '2648ac1f-8786-40fb-80f8-14bd84511449'; // DSHグループ
const DSH_CLIENT_ID    = '1f4f2ade-4eeb-4f65-8fbd-394378a63518'; // dstyle-survey
// 社員としてアクセスを許可するM365グループ（いずれかに所属していれば可）
const STAFF_GROUP_IDS = [
    '6e4af16e-cfe1-49a6-968e-05b8cef847d8', // ディライトテクノロジーズ事業部
    '84b52c84-a162-43e0-a4be-30bc13ff36b0'  // 全社連絡用
];
// ポータルに入れるM365グループ（msalauth の ALLOWED_GROUPS.portal と同じ）
const PORTAL_GROUP_ID = '6e4af16e-cfe1-49a6-968e-05b8cef847d8'; // ディライトテクノロジーズ事業部
const CHIEF_TENANT_KEY = 'diana';                                // 対象テナント（アンケート側）
// チーフ用画面には出さないフォーム（コンテスト対象でも、応募一覧（本部用）にだけ出す）
const CHIEF_HIDDEN_SURVEYS = [
    'survey_380f2d9c-a52d-458b-81b1-18fd753e34d7'   // 次年度エントリー用フォーム
];

// チーフ用トークンの発行元（サブドメインはGUID形式・ドメイン名形式の両方を許容）
const CHIEF_METADATA_URL = `https://${CHIEF_TENANT_ID}.ciamlogin.com/${CHIEF_TENANT_ID}/v2.0/.well-known/openid-configuration`;
const CHIEF_ISSUERS = [
    `https://${CHIEF_TENANT_ID}.ciamlogin.com/${CHIEF_TENANT_ID}/v2.0`,
    `https://login.microsoftonline.com/${CHIEF_TENANT_ID}/v2.0`
];
const DSH_METADATA_URL = `https://login.microsoftonline.com/${DSH_TENANT_ID}/v2.0/.well-known/openid-configuration`;
const DSH_ISSUERS = [
    `https://login.microsoftonline.com/${DSH_TENANT_ID}/v2.0`,
    `https://sts.windows.net/${DSH_TENANT_ID}/`
];

// ----------------------------------------------------
// 🔏 IDトークンの署名検証（JWKSを取得してRS256で検証）
// ----------------------------------------------------
const jwksCache = {}; // { metadataUrl: { keys, fetchedAt } }

async function getJwks(metadataUrl, forceRefresh) {
    const cached = jwksCache[metadataUrl];
    if (!forceRefresh && cached && (Date.now() - cached.fetchedAt) < 6 * 60 * 60 * 1000) {
        return cached.keys;
    }
    const metaRes = await fetch(metadataUrl);
    if (!metaRes.ok) throw new Error('OIDCメタデータの取得に失敗しました');
    const meta = await metaRes.json();
    if (!meta.jwks_uri) throw new Error('jwks_uri が取得できません');
    const jwksRes = await fetch(meta.jwks_uri);
    if (!jwksRes.ok) throw new Error('JWKSの取得に失敗しました');
    const jwks = await jwksRes.json();
    jwksCache[metadataUrl] = { keys: jwks.keys || [], fetchedAt: Date.now() };
    return jwksCache[metadataUrl].keys;
}

async function verifyIdToken(idToken, metadataUrl, allowedIssuers, expectedAudience) {
    const parts = String(idToken || '').split('.');
    if (parts.length !== 3) throw new Error('トークンの形式が不正です');

    const header  = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (header.alg !== 'RS256') throw new Error('署名アルゴリズムが不正です');

    let keys = await getJwks(metadataUrl);
    let jwk = keys.find(k => k.kid === header.kid);
    if (!jwk) {
        // 鍵のローテーション直後を考慮して再取得
        keys = await getJwks(metadataUrl, true);
        jwk = keys.find(k => k.kid === header.kid);
    }
    if (!jwk) throw new Error('署名鍵が見つかりません');

    const publicKey = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
    const verified = crypto.createVerify('RSA-SHA256')
        .update(parts[0] + '.' + parts[1])
        .verify(publicKey, Buffer.from(parts[2], 'base64url'));
    if (!verified) throw new Error('署名の検証に失敗しました');

    if (allowedIssuers.indexOf(payload.iss) < 0) throw new Error('トークンの発行元が不正です');
    if (payload.aud !== expectedAudience) throw new Error('トークンの対象アプリが不正です');

    const now = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp <= now) throw new Error('トークンの有効期限が切れています');
    if (payload.nbf && payload.nbf > now + 300) throw new Error('トークンの有効開始前です');

    return payload;
}

// ----------------------------------------------------
// 🔤 コンテスト回答のマージ（閲覧ページと同じロジック）
// ----------------------------------------------------
const KEY_DIANA_LABELS       = ['応募者 ダイアナコード', 'ダイアナコード'];
const KEY_DIANA_LABELS_CHIEF = ['メンバーのダイアナコード', 'メンバー ダイアナコード', '応募者 ダイアナコード', 'ダイアナコード'];

// 全角→半角、空白・ハイフン・アンダースコアを除去して大文字化（先頭の0は保持）
function normalizeCode(v) {
    if (v == null) return '';
    return String(v)
        .replace(/[Ａ-Ｚａ-ｚ０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
        .replace(/[\s\-\u2010\u2011\u2012\u2013\u2014\uFF0D_]/g, '')
        .trim()
        .toUpperCase();
}

function isSalonCode(v) {
    return /^\d{5}$/.test(String(v == null ? '' : v).trim());
}

// keywords は優先度順に探す
function pickAnswer(answers, labelMap, keywords) {
    for (const kw of keywords) {
        for (const [k, v] of Object.entries(answers || {})) {
            const label = labelMap[k] || k;
            if (label.includes(kw) || k.includes(kw)) {
                return (typeof v === 'object' && v !== null) ? (v.value || '') : String(v == null ? '' : v);
            }
        }
    }
    return '';
}

// 応募区分の判定に使う設問ラベル
const ROLE_MARKER_CHIEF  = 'ダイアナスタート前の全身写真';
const ROLE_MARKER_MEMBER = 'サクセスストーリー';

// アンケートの設問構成から応募区分を自動判定する
// （手動設定 contestRole が入っている場合はそちらを優先）
function surveyRole(s) {
    const labels = (s.questions || []).map(q => String(q.label || ''));
    // 「サクセスストーリー」を先に判定する
    // （メンバー用フォームにも写真の設問があるため、写真だけでは区別できない）
    if (labels.some(l => l.includes(ROLE_MARKER_MEMBER))) return 'member';
    if (labels.some(l => l.includes(ROLE_MARKER_CHIEF)))  return 'chief';
    return s.contestRole === 'chief' ? 'chief' : 'member';
}
function surveyGroupId(s) { return s.contestGroupId || ('single_' + s.id); }

// parts: [{ survey, role, labelMap, responses }]
function mergeContestResponses(parts) {
    const multi = parts.length > 1;
    const map = new Map();
    const unkeyed = [];

    parts.forEach(p => {
        (p.responses || []).forEach(r => {
            // 照合はダイアナコードのみ（応募フォームからサロンコード欄を廃止したため）
            const diana = pickAnswer(r.answers, p.labelMap, p.role === 'chief' ? KEY_DIANA_LABELS_CHIEF : KEY_DIANA_LABELS);
            const nd = normalizeCode(diana);
            if (!multi || !nd) { unkeyed.push({ r, role: p.role, diana: nd }); return; }
            if (!map.has(nd)) map.set(nd, { key: nd, memberCode: nd, member: [], chief: [] });
            map.get(nd)[p.role].push(r);
        });
    });

    const byNewest = (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0);

    const entries = [...map.values()].map(g => {
        g.member.sort(byNewest);
        g.chief.sort(byNewest);
        const m = g.member[0] || null;
        const c = g.chief[0] || null;
        return {
            id: 'merged_' + g.key,
            key: g.key,
            salonCode: '',   // 後段でPostgreSQLから解決する
            memberCode: g.memberCode,
            status: (m && c) ? 'complete' : (m ? 'member_only' : 'chief_only'),
            createdAt: (m && m.createdAt) || (c && c.createdAt) || null,
            memberAt: m ? m.createdAt : null,
            chiefAt: c ? c.createdAt : null,
            resubmit: Math.max(0, g.member.length - 1) + Math.max(0, g.chief.length - 1),
            answers: Object.assign({}, m ? m.answers : {}, c ? c.answers : {}),
            memberKeys: m ? Object.keys(m.answers || {}) : []   // メンバー用フォームが回答した設問
        };
    });

    unkeyed.forEach(u => {
        entries.push({
            id: u.r.id,
            key: null,
            salonCode: '',
            memberCode: u.diana || '',
            status: multi ? 'unkeyed' : 'single',
            createdAt: u.r.createdAt || null,
            memberAt: u.role === 'member' ? (u.r.createdAt || null) : null,
            chiefAt:  u.role === 'chief'  ? (u.r.createdAt || null) : null,
            resubmit: 0,
            answers: u.r.answers || {},
            memberKeys: u.role === 'member' ? Object.keys(u.r.answers || {}) : []
        });
    });

    entries.sort(byNewest);
    return entries;
}

// ----------------------------------------------------
// 📎 添付ファイル（回答内のBlobパス）→ 読み取りSAS URL
// ※サロンで絞り込んだ後の回答に対してのみ発行する（他サロンのURLは作らない）
// ----------------------------------------------------
function isBlobPathValue(v) {
    if (typeof v !== 'string' || !v) return false;
    if (v.startsWith('https://')) return v.indexOf('.blob.core.windows.net/') > 0;
    return /^(diana|herbelle|dstylehd)\//.test(v);
}

function fileKindOf(name) {
    const n = String(name || '').toLowerCase().split('?')[0];
    if (/\.(png|jpe?g|gif|webp|bmp)$/.test(n)) return 'image';
    if (/\.pdf$/.test(n)) return 'pdf';
    if (/\.(xlsx?|csv)$/.test(n)) return 'excel';
    if (/\.(docx?)$/.test(n)) return 'word';
    return 'file';
}

function buildFileList(answers, labels) {
    const files = [];
    const push = (qid, blobName, nameHint) => {
        if (!blobName) return;
        let url = null;
        try { url = generateSasUrl(blobName, 'r', 120); } catch (e) { url = null; }
        if (!url) return;
        const fileName = String(nameHint || blobName).split('?')[0].split('/').pop();
        files.push({
            qid,
            label: (labels && labels[qid]) || qid,
            blobName,
            fileName,
            url,
            kind: fileKindOf(fileName)
        });
    };
    // フルURLで保存されている場合はコンテナ名以降をBlob名として取り出す
    const toBlobName = (v) => {
        if (!v.startsWith('https://')) return v;
        const m = v.match(/^https:\/\/[^/]+\.blob\.core\.windows\.net\/[^/]+\/(.+?)(\?|$)/);
        return m ? decodeURIComponent(m[1]) : null;
    };
    Object.entries(answers || {}).forEach(([qid, v]) => {
        const vals = Array.isArray(v) ? v : [v];
        vals.forEach(item => {
            if (typeof item === 'string' && isBlobPathValue(item)) {
                push(qid, toBlobName(item), item);
            } else if (item && typeof item === 'object' && item.blobName) {
                push(qid, item.blobName, item.name || item.blobName);
            }
        });
    });
    return files;
}

// ----------------------------------------------------
// 🗑️ 論理削除
//
// ダッシュボードからの削除は、データを消さずに削除済みの印を付ける。
// 誤操作からの復旧を容易にするため。
//
// 【復元方法】Cosmos DB のデータ エクスプローラーで対象ドキュメントを開き、
//   "isDeleted": true → false（または項目自体を削除）に書き換えて保存する。
//
// 【完全に消す場合】同じくデータ エクスプローラーからドキュメントを削除する。
// ----------------------------------------------------
async function softDelete(container, id, partitionKey, userName) {
    const { resource } = await container.item(id, partitionKey).read();
    if (!resource) throw new Error('対象が見つかりません');
    resource.isDeleted = true;
    resource.deletedAt = new Date().toISOString();
    resource.deletedBy = userName || 'unknown';
    await container.items.upsert(resource);
    return resource;
}

// ----------------------------------------------------
// 🗄️ 簡易キャッシュ（アクセス集中時の負荷軽減）
//
// ・Functionsのインスタンスごとにメモリ上で保持する
// ・同じ処理が同時に何度も走らないよう、実行中のPromiseを共有する
//   （案内メール送信直後など、一斉アクセス時にDBへ殺到するのを防ぐ）
// ----------------------------------------------------
const _cache = new Map();       // key -> { value, expires }
const _inFlight = new Map();    // key -> Promise（実行中の処理）

async function cached(key, ttlMs, producer) {
    const now = Date.now();
    const hit = _cache.get(key);
    if (hit && hit.expires > now) return hit.value;

    // 同じキーの処理が実行中なら、その完了を待つ（重複実行を防ぐ）
    const running = _inFlight.get(key);
    if (running) return running;

    const promise = (async () => {
        try {
            const value = await producer();
            _cache.set(key, { value, expires: Date.now() + ttlMs });
            // 上限を超えたら古いものから捨てる
            if (_cache.size > 200) {
                const oldest = [..._cache.entries()].sort((a, b) => a[1].expires - b[1].expires)[0];
                if (oldest) _cache.delete(oldest[0]);
            }
            return value;
        } finally {
            _inFlight.delete(key);
        }
    })();

    _inFlight.set(key, promise);
    return promise;
}

function clearCache(prefix) {
    [..._cache.keys()].forEach(k => { if (!prefix || k.startsWith(prefix)) _cache.delete(k); });
}

// ----------------------------------------------------
// 🐘 ダイアナコード → サロンコードの一括解決
// 応募フォームからサロンコード欄を廃止したため、
// customer_master を参照して応募者の所属サロンを特定する
// ----------------------------------------------------
async function resolveSalonCodes(dianaCodes, context) {
    // { ダイアナコード: { salonCode, nameKanji, nameKana } }
    const result = {};
    const codes = [...new Set((dianaCodes || []).map(c => String(c || '').trim()).filter(Boolean))];
    if (codes.length === 0 || !process.env.PG_HOST) return result;

    // 既にキャッシュにあるコードは問い合わせ対象から除く
    const missing = [];
    codes.forEach(c => {
        const hit = _cache.get('salon:' + c);
        if (hit && hit.expires > Date.now()) result[c] = hit.value;
        else missing.push(c);
    });
    if (missing.length === 0) return result;

    const schema = process.env.PG_SCHEMA || 'public';
    try {
        const pool = getPgPool();
        const { rows } = await pool.query(
            `SELECT TRIM(c.diana_code::text) AS diana_code,
                    TRIM(c.salon_code::text) AS salon_code,
                    c.last_name_kanji, c.first_name_kanji,
                    c.last_name_kana,  c.first_name_kana,
                    m.gp_club_type
             FROM ${schema}.customer_master c
             LEFT JOIN ${schema}.member_tbl m ON TRIM(m.diana_cd::text) = TRIM(c.diana_code::text)
             WHERE c.transfer_delete_flag::text = '0'
               AND TRIM(c.diana_code::text) = ANY($1::text[])`,
            [missing]
        );
        const ttl = 30 * 60 * 1000;   // 会員マスタは頻繁に変わらないため30分保持
        rows.forEach(r => {
            if (!r.diana_code) return;
            const info = {
                salonCode: r.salon_code || '',
                nameKanji: ((r.last_name_kanji || '') + ' ' + (r.first_name_kanji || '')).trim(),
                nameKana:  ((r.last_name_kana  || '') + ' ' + (r.first_name_kana  || '')).trim(),
                gpClub:    String(r.gp_club_type || '') === '001'
            };
            result[r.diana_code] = info;
            _cache.set('salon:' + r.diana_code, { value: info, expires: Date.now() + ttl });
        });
        if (context) context.log(`[resolveSalonCodes] 問い合わせ${missing.length}件 / 解決${rows.length}件（キャッシュ利用 ${codes.length - missing.length}件）`);
    } catch (e) {
        if (context) context.log('[resolveSalonCodes] エラー: ' + e.message);
    }
    return result;
}

// ----------------------------------------------------
// 🎫 【GP倶楽部の資格確認】応募フォームの確認画面から呼ばれる
//
// POST /api/gp-check   body: { dia_cd, tenant }
//
// ⚠️ 公開ページ（未認証）から呼ばれるため、以下の制限を設けている
//   ・返すのは資格の有無のみ（氏名・生年月日などは一切返さない）
//   ・ダイアナコードの形式が合わない場合は問い合わせない
//   ・同一IPからの短時間の連続照会を制限する
//   ・照会履歴をアクセスログに残す
// ----------------------------------------------------
const _gpRate = new Map();   // IP -> { count, resetAt }

function checkRateLimit(ip, limit, windowMs) {
    const now = Date.now();
    const rec = _gpRate.get(ip);
    if (!rec || rec.resetAt < now) {
        _gpRate.set(ip, { count: 1, resetAt: now + windowMs });
        return true;
    }
    rec.count++;
    if (_gpRate.size > 5000) _gpRate.clear();   // 肥大化防止
    return rec.count <= limit;
}

app.http('gpCheck', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'gp-check',
    handler: async (request, context) => {
        const ip = request.headers.get('x-forwarded-for') || 'unknown';
        try {
            const body = await request.json().catch(() => ({}));
            const diaCd = String(body.dia_cd || '').trim();

            // 形式チェック（数字のみ・4〜12桁）。合わない場合は問い合わせない
            if (!/^\d{4,12}$/.test(diaCd)) {
                return secureJson({ status: 'invalid' });
            }
            // 1分あたり20回まで
            if (!checkRateLimit(ip, 20, 60 * 1000)) {
                return { status: 429, headers: SECURITY_HEADERS, jsonBody: { error: '照会が多すぎます。しばらく待ってからお試しください。' } };
            }
            if (!process.env.PG_HOST) return secureJson({ status: 'unavailable' });

            const schema = process.env.PG_SCHEMA || 'public';
            const result = await cached('gp:' + diaCd, 10 * 60 * 1000, async () => {
                const pool = getPgPool();
                const cust = await pool.query(
                    `SELECT TRIM(diana_code::text) AS diana_code
                     FROM ${schema}.customer_master
                     WHERE transfer_delete_flag::text = '0' AND TRIM(diana_code::text) = $1 LIMIT 1`,
                    [diaCd]
                );
                if (cust.rows.length === 0) return { status: 'notfound' };

                const mem = await pool.query(
                    `SELECT gp_club_type FROM ${schema}.member_tbl
                     WHERE TRIM(diana_cd::text) = $1 LIMIT 1`,
                    [diaCd]
                );
                const gp = mem.rows.length > 0 ? String(mem.rows[0].gp_club_type || '') : '';
                return { status: 'ok', gpClub: gp === '001' };
            });

            // 照会履歴を記録（異常な連続照会を後から検知できるようにする）
            try {
                const container = await getContainer();
                await container.items.create({
                    id: crypto.randomUUID(),
                    docType: 'access_log',
                    tenant: String(body.tenant || 'diana'),
                    app: 'gp-check',
                    result: result.status,
                    ip,
                    createdAt: new Date().toISOString()
                }).catch(() => {});
            } catch (e) {}

            return secureJson(result);

        } catch (e) {
            context.log('[gp-check] エラー: ' + e.message);
            return secureJson({ status: 'error' });
        }
    }
});

// ----------------------------------------------------
// 🔐 【チーフ用認証】チーフ／社員のIDトークンを検証してロール付きトークンを発行
// POST /api/chiefauth
// body: { mode: 'chief' | 'staff', idToken, accessToken }
// ----------------------------------------------------
app.http('chiefauth', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        const ip = request.headers.get('x-forwarded-for') || 'unknown';
        const writeLog = async (result, meta) => {
            try {
                const container = await getContainer();
                await container.items.create(Object.assign({
                    id: crypto.randomUUID(),
                    docType: 'access_log',
                    tenant: CHIEF_TENANT_KEY,
                    app: 'chief-contest',
                    result,
                    ip,
                    createdAt: new Date().toISOString()
                }, meta || {})).catch(() => {});
            } catch (e) {}
        };

        try {
            const body = await request.json().catch(() => ({}));
            const { mode, idToken, accessToken } = body;
            if (!idToken || (mode !== 'chief' && mode !== 'staff')) {
                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'mode と idToken は必須です' } };
            }

            // ---- チーフ（DIANA-SALONテナント）----
            if (mode === 'chief') {
                let payload;
                try {
                    payload = await verifyIdToken(idToken, CHIEF_METADATA_URL, CHIEF_ISSUERS, CHIEF_CLIENT_ID);
                } catch (e) {
                    await writeLog('failure', { userName: 'unknown（検証失敗）', userEmail: 'unknown', error: e.message });
                    return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: 'トークンの検証に失敗しました' } };
                }

                // サロンコードは preferred_username（5桁・先頭0を保持）から取得する
                const salonCode = String(payload.preferred_username || '').trim();
                if (!isSalonCode(salonCode)) {
                    await writeLog('forbidden', {
                        userName: payload.name || 'unknown',
                        userEmail: payload.preferred_username || 'unknown',
                        error: 'サロンコードを持たないアカウント'
                    });
                    return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'このアカウントにはサロンコードが設定されていません。管理者にお問い合わせください。' } };
                }

                const token = await issueScopedToken({
                    role: 'chief',
                    salonCode,
                    userName: payload.name || salonCode,
                    userEmail: payload.preferred_username || ''
                });
                await writeLog('success', { userName: payload.name || salonCode, userEmail: payload.preferred_username || '', salonCode, role: 'chief' });
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: { token, role: 'chief', salonCode, userName: payload.name || salonCode } };
            }

            // ---- 社員（DSHテナント）----
            let payload;
            try {
                payload = await verifyIdToken(idToken, DSH_METADATA_URL, DSH_ISSUERS, DSH_CLIENT_ID);
            } catch (e) {
                await writeLog('failure', { userName: 'unknown（検証失敗）', userEmail: 'unknown', error: e.message });
                return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: 'トークンの検証に失敗しました' } };
            }

            const userName  = payload.name || payload.preferred_username || 'unknown';
            const userEmail = payload.preferred_username || payload.upn || 'unknown';

            // M365グループ（ディライトテクノロジーズ事業部）に所属していることを必須とする
            let userGroups = [];
            if (accessToken) {
                try {
                    const graphRes = await fetch('https://graph.microsoft.com/v1.0/me/memberOf?$select=id', {
                        headers: { Authorization: 'Bearer ' + accessToken }
                    });
                    if (graphRes.ok) {
                        const graphData = await graphRes.json();
                        userGroups = (graphData.value || []).map(g => g.id);
                    }
                } catch (e) { context.log('[chiefauth] Graph error: ' + e.message); }
            }
            const isStaff = userGroups.some(g => STAFF_GROUP_IDS.indexOf(g) >= 0);
            if (!isStaff) {
                await writeLog('forbidden', { userName, userEmail, error: 'グループ未所属' });
                return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'この画面へのアクセス権限がありません' } };
            }

            const token = await issueScopedToken({ role: 'staff', userName, userEmail });
            await writeLog('success', { userName, userEmail, role: 'staff' });
            // portal: ポータルに入れる人か（画面にポータルへ戻るリンクを出すかの判定に使う）
            const portal = userGroups.includes(PORTAL_GROUP_ID);
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: { token, role: 'staff', userName, portal } };

        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📋 【チーフ用コンテスト取得】自サロン分のみ返す
// GET /api/contest-entries              → コンテスト一覧
// GET /api/contest-entries?groupId=xxx  → 応募一覧（マージ済み。チーフにはGP倶楽部入会者のみ）
//   社員のみ &salon=12345 でサロンを指定できる（省略時は全サロン分）
//   ※チーフのサロンコードは必ずトークンから取得し、クエリからは受け取らない
// ----------------------------------------------------
app.http('contestEntries', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'contest-entries',
    handler: async (request, context) => {
        try {
            const tokenDoc = await getTokenDoc(request.headers.get('x-admin-token'));
            if (!tokenDoc) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };

            const role = tokenDoc.role;
            if (role !== 'chief' && role !== 'staff') {
                return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'この操作は許可されていません' } };
            }

            const url = new URL(request.url);
            const groupId = url.searchParams.get('groupId');

            // ---- 対象サロンの決定（チーフはトークン固定）----
            let salonCode;
            if (role === 'chief') {
                salonCode = String(tokenDoc.salonCode || '');
                if (!isSalonCode(salonCode)) {
                    return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'サロンコードが取得できません' } };
                }
            } else {
                // 空欄なら全サロン分を返す（社員のみ）
                salonCode = String(url.searchParams.get('salon') || '').trim();
                if (groupId && salonCode && !isSalonCode(salonCode)) {
                    return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'サロンコード（5桁）を指定してください' } };
                }
            }

            const container = await getContainer();

            // ---- コンテスト対象アンケートを取得（60秒キャッシュ）----
            const surveys = await cached('contestSurveys', 60 * 1000, async () => {
                const { resources } = await container.items.query({
                    query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.docType = 'survey_definition' AND c.isContest = true AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
                    parameters: [{ name: "@tenant", value: CHIEF_TENANT_KEY }]
                }).fetchAll();
                return (resources || []).filter(s => CHIEF_HIDDEN_SURVEYS.indexOf(s.id) < 0);
            });

            // グループ単位にまとめる
            const groupMap = new Map();
            surveys.forEach(s => {
                const gid = surveyGroupId(s);
                if (!groupMap.has(gid)) {
                    groupMap.set(gid, { groupId: gid, title: s.contestGroupTitle || s.title, createdAt: s.createdAt, surveys: [] });
                }
                const g = groupMap.get(gid);
                if (s.contestGroupTitle) g.title = s.contestGroupTitle;
                if (new Date(s.createdAt) > new Date(g.createdAt)) g.createdAt = s.createdAt;
                g.surveys.push(s);
            });
            const groups = [...groupMap.values()].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

            const contests = groups.map(g => ({
                groupId: g.groupId,
                title: g.title,
                roles: g.surveys.map(surveyRole),
                active: g.surveys.some(s => s.active !== false)
            }));

            // ---- 一覧のみの要求 ----
            if (!groupId) {
                return secureJson({
                    role,
                    salonCode: role === 'chief' ? salonCode : null,
                    userName: tokenDoc.userName || '',
                    contests
                });
            }

            const group = groups.find(g => g.groupId === groupId);
            if (!group) return { status: 404, headers: SECURITY_HEADERS, jsonBody: { error: '指定のコンテストが見つかりません' } };

            // ---- 回答を取得してマージ（コンテスト単位でキャッシュ）----
            // 一斉アクセス時に全員分がDBへ問い合わせるのを防ぐ。
            // サロンでの絞り込みはキャッシュ後に行うため、他サロンのデータが混ざることはない。
            const refresh = url.searchParams.get('refresh') === '1';
            if (refresh) clearCache('contest:' + groupId);

            const built = await cached('contest:' + groupId, 60 * 1000, async () => {
            const parts = [];
            for (const s of group.surveys) {
                const { resources: responses } = await container.items.query({
                    query: "SELECT * FROM c WHERE c.tenant = @tenant AND c.surveyId = @surveyId AND c.docType = 'survey_response' AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false) ORDER BY c.createdAt DESC",
                    parameters: [{ name: "@tenant", value: CHIEF_TENANT_KEY }, { name: "@surveyId", value: s.id }]
                }).fetchAll();
                const labelMap = {};
                (s.questions || []).forEach(q => { if (q.id && q.label) labelMap[q.id] = q.label; });
                parts.push({ survey: s, role: surveyRole(s), labelMap, responses: responses || [] });
            }

            // 質問ラベル（複数アンケートの場合、チーフ用だけの設問に【チーフ】を接頭）
            // メンバー用と同じ設問（設問IDが共通）は、どちらのフォームの回答か区別できないため付けない
            // メンバー用 → チーフ用 の順に並べる
            const questionLabels = {};
            const orderedParts = parts.slice().sort((a, b) => (a.role === 'member' ? 0 : 1) - (b.role === 'member' ? 0 : 1));
            orderedParts.forEach(p => {
                Object.entries(p.labelMap).forEach(([qid, label]) => {
                    if (qid in questionLabels) return;   // 先に登録した設問（共通設問）はそのまま
                    questionLabels[qid] = (p.role === 'chief' && parts.length > 1) ? '【チーフ】' + label : label;
                });
            });

            const all = mergeContestResponses(parts);

            // ---- 応募者の所属サロンをPostgreSQLから解決 ----
            // 応募フォームにサロンコード欄が無いため、ダイアナコードから引く
            const salonMap = await resolveSalonCodes(all.map(e => e.memberCode), context);
            all.forEach(e => {
                const info = salonMap[normalizeCode(e.memberCode)] || salonMap[String(e.memberCode || '').trim()] || null;
                e.salonCode = info ? info.salonCode : '';
                e.nameKanji = info ? info.nameKanji : '';
                e.nameKana  = info ? info.nameKana  : '';
                e.gpClub    = info ? info.gpClub    : null;   // null = 会員データなし
            });

            return { all, questionLabels };
            });

            const all = built.all;
            const questionLabels = built.questionLabels;

            // ---- サロンで絞り込み（ここが情報分離の要）----
            // 絞り込まないのは、社員がサロンを指定しなかった場合だけ。
            // このときはサロンを特定できなかった応募も含めて全件を返す。
            const showAll = role === 'staff' && !salonCode;
            const target = normalizeCode(salonCode);
            // チーフにはGP倶楽部入会者だけを返す（会員DBの現在の状態で判定）。社員は全員見られる。
            const gpOnly = role === 'chief';
            const entries = all
                .filter(e => showAll || (e.salonCode && normalizeCode(e.salonCode) === target))
                .filter(e => !gpOnly || e.gpClub === true)
                .map(e => Object.assign({}, e, { files: buildFileList(e.answers, questionLabels) }));

            // サロンを特定できなかった応募の件数（DB未登録・コード誤りの可能性）
            const unresolved = all.filter(e => !e.salonCode).length;

            // 誰がどのサロンを閲覧したかを記録
            await container.items.create({
                id: crypto.randomUUID(),
                docType: 'access_log',
                tenant: CHIEF_TENANT_KEY,
                app: 'chief-contest',
                result: 'view',
                role,
                salonCode: salonCode || 'all',
                groupId,
                count: entries.length,
                ip: request.headers.get('x-forwarded-for') || 'unknown',
                userName: tokenDoc.userName || '',
                userEmail: tokenDoc.userEmail || '',
                createdAt: new Date().toISOString()
            }).catch(() => {});

            return secureJson({
                role,
                salonCode,
                userName: tokenDoc.userName || '',
                groupId,
                groupTitle: group.title,
                contests,
                questionLabels,
                entries,
                unresolved   // サロンを特定できなかった応募の件数
            });

        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📁 【ファイルアップロード】回答者向け SAS URL 発行
// POST /api/fileupload
// Body: { tenant, surveyId, responseId, fileName, contentType }
// Returns: { uploadUrl, blobName }
// ----------------------------------------------------
app.http('fileupload', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const body = await request.json().catch(() => ({}));
            const { tenant, surveyId, responseId, fileName, contentType, displayName } = body;
            if (!tenant || !surveyId || !responseId || !fileName) {
                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant, surveyId, responseId, fileName は必須です' } };
            }
            // ファイル名をサニタイズ
            // 拡張子を保ったまま、分かりやすいファイル名で保存する
            // displayName 例：「ゴールデンプロポーションコンテスト_秋葉薫_【スタート前全身】」
            const ext = (fileName.match(/\.[^.]+$/) || [''])[0];
            const baseName = displayName ? (displayName + ext) : fileName;
            const safeName = baseName.replace(/[^a-zA-Z0-9.\-_\u3040-\u9FFF\uFF00-\uFFEF【】]/g, '_');
            const blobName = `${tenant}/${surveyId}/${responseId}/${Date.now()}_${safeName}`;
            const uploadUrl = generateSasUrl(blobName, 'cw', 30); // create + write, 30分
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: { uploadUrl, blobName } };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📁 【スタッフアップロード】管理者向け SAS URL 発行
// POST /api/staffupload
// Body: { tenant, surveyId, responseId, fileName }
// Returns: { uploadUrl, blobName }
// ----------------------------------------------------
app.http('staffupload', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            const body = await request.json().catch(() => ({}));
            const { tenant, surveyId, responseId, fileName } = body;
            if (!tenant || !surveyId || !responseId || !fileName) {
                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant, surveyId, responseId, fileName は必須です' } };
            }
            const safeName = fileName.replace(/[^a-zA-Z0-9.\-_\u3040-\u9FFF\uFF00-\uFFEF]/g, '_');
            const blobName = `${tenant}/${surveyId}/${responseId}/staff_${Date.now()}_${safeName}`;
            const uploadUrl = generateSasUrl(blobName, 'cw', 30);
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: { uploadUrl, blobName } };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📁 【ファイルダウンロード】SAS URL 発行
// GET /api/filedownload?blobName=xxx&tenant=xxx
// Returns: { downloadUrl }
// ----------------------------------------------------
app.http('filedownload', {
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            const url = new URL(request.url);
            const blobName = url.searchParams.get('blobName');
            if (!blobName) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'blobName は必須です' } };
            const downloadUrl = generateSasUrl(blobName, 'r', 60); // read, 60分
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: { downloadUrl } };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📁 【ファイル一覧】回答IDに紐づくファイル一覧
// GET /api/filelist?tenant=xxx&surveyId=xxx&responseId=xxx
// Returns: [{ blobName, fileName, size, lastModified }]
// ----------------------------------------------------
app.http('filelist', {
    methods: ['GET'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            const url = new URL(request.url);
            const tenant = url.searchParams.get('tenant');
            const surveyId = url.searchParams.get('surveyId');
            const responseId = url.searchParams.get('responseId');
            if (!tenant || !surveyId || !responseId) {
                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant, surveyId, responseId は必須です' } };
            }
            const prefix = `${tenant}/${surveyId}/${responseId}/`;
            const blobServiceClient = getBlobServiceClient();
            const containerClient = blobServiceClient.getContainerClient(process.env.BLOB_CONTAINER_NAME || 'survey-files');
            const files = [];
            for await (const blob of containerClient.listBlobsFlat({ prefix })) {
                const fileName = blob.name.split('/').pop().replace(/^\d+_/, '').replace(/^staff_\d+_/, '');
                files.push({
                    blobName: blob.name,
                    fileName,
                    size: blob.properties.contentLength,
                    lastModified: blob.properties.lastModified,
                    isStaffUpload: blob.name.includes('/staff_')
                });
            }
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: files };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 📁 【ファイル削除】管理者向け
// DELETE /api/filedelete?blobName=xxx
// ----------------------------------------------------
app.http('filedelete', {
    methods: ['DELETE'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const token = request.headers.get('x-admin-token');
            if (!await verifyToken(token)) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            const url = new URL(request.url);
            const blobName = url.searchParams.get('blobName');
            if (!blobName) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'blobName は必須です' } };
            const blobServiceClient = getBlobServiceClient();
            const containerClient = blobServiceClient.getContainerClient(process.env.BLOB_CONTAINER_NAME || 'survey-files');
            await containerClient.deleteBlob(blobName);
            return { status: 200, headers: SECURITY_HEADERS, jsonBody: { status: 'deleted' } };
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 🐘 PostgreSQL 接続プール
// ----------------------------------------------------
let pgPool = null;
function getPgPool() {
    if (!pgPool) {
        pgPool = new Pool({
            host:                    process.env.PG_HOST,
            port:                    parseInt(process.env.PG_PORT || '5432'),
            database:                process.env.PG_DB,
            user:                    process.env.PG_USER,
            password:                process.env.PG_PASS,
            ssl:                     process.env.PG_SSLMODE === 'require' ? { rejectUnauthorized: false } : false,
            // 一斉アクセスに備えて拡大（キャッシュにより実際の同時接続はこれより少ない）
            // ※PostgreSQLは別サブスクリプションの共用DBのため、増やす際は管理部門と要調整
            max:                     20,
            idleTimeoutMillis:       30000,
            connectionTimeoutMillis: 30000,
        });

        // 接続エラーをプールレベルでキャッチしてクラッシュ防止
        pgPool.on('error', (err) => {
            console.error('[PgPool] 予期せぬエラー:', err.message);
            pgPool = null; // 次回呼び出し時に再生成
        });
    }
    return pgPool;
}

// PostgreSQL ウォームアップ: Functions 起動時にバックグラウンドで接続を確立しておく
if (process.env.PG_HOST) {
    setTimeout(() => {
        getPgPool().connect()
            .then(client => {
                console.log('[PgPool] warmup complete');
                client.release();
            })
            .catch(err => console.error('[PgPool] 㦩ォームアップ失敗:', err.message));
    }, 0);
}

// ----------------------------------------------------
// 👗 【Diana採寸データ取得】PostgreSQL連携
// POST /api/diana-member
// body: { sldsslcd, dia_cd, b_day, contestGroupId }
// ----------------------------------------------------
const { ageOn, applyBodyDate, bodyDateFrom } = require('../ideal-values');

// 採寸の基準日（3/31）。この日までの体型と、この日時点の年齢の理想値で比べる
// アワードの応募は毎年 1/1〜4/4 で、3/31までの体型で応募する。年ごとの設定は要らない
//   起点の日：受付期間の開始日。未設定なら、フォームを作った日（いちばん早いもの）
//   基準日  ：起点の日以降、最初に来る3/31
// メンバー用とチーフ用がそろったコンテストだけが対象（次年度エントリー用フォームなどは null）
async function getContestBodyDate(groupId) {
    if (!groupId) return null;
    return cached('bodydate:' + groupId, 5 * 60 * 1000, async () => {
        const container = await getContainer();
        const { resources } = await container.items.query({
            query: "SELECT c.id, c.createdAt, c.contestRole, c.questions FROM c WHERE c.tenant = @tenant AND c.docType = 'survey_definition' AND c.isContest = true AND c.contestGroupId = @gid AND (NOT IS_DEFINED(c.isDeleted) OR c.isDeleted = false)",
            parameters: [{ name: '@tenant', value: CHIEF_TENANT_KEY }, { name: '@gid', value: groupId }]
        }).fetchAll();
        const roles = resources.map(surveyRole);
        if (!roles.includes('member') || !roles.includes('chief')) return null;

        const periods = await Promise.all(resources.map(s => container.item('period_survey_' + s.id, 'survey_period').read()));
        const starts = periods.map(r => r.resource && r.resource.startDate).filter(Boolean).sort();
        if (starts.length > 0) return bodyDateFrom(starts[starts.length - 1]);

        const created = resources.map(s => s.createdAt).filter(Boolean).sort()[0];
        return created ? bodyDateFrom(new Date(+new Date(created) + 9 * 60 * 60 * 1000).toISOString().slice(0, 10)) : null;
    });
}

app.http('diana-member', {
    methods: ['POST'],
    authLevel: 'anonymous',
    handler: async (request, context) => {
        try {
            const tokenDoc = await getTokenDoc(request.headers.get('x-admin-token'));
            if (!tokenDoc) {
                return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            }
            // 採寸データは管理画面（アワード閲覧ページ）専用。
            // チーフ用画面では表示しないため、chief / staff トークンは受け付けない
            const callerRole = tokenDoc.role || 'admin';
            if (callerRole !== 'admin') {
                return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'この操作は許可されていません' } };
            }

            const body = await request.json().catch(() => ({}));
            const { salon_code, sldsslcd, dia_cd, b_day, contestGroupId } = body;
            const bodyDate = await getContestBodyDate(String(contestGroupId || ''));
            const salonCode = salon_code || sldsslcd; // 旧パラメータ名(sldsslcd)も後方互換で受付

            if (!dia_cd) {
                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'dia_cd は必須です' } };
            }

            const schema = process.env.PG_SCHEMA || 'public';

            // 同じ応募者の照会が繰り返されるため、結果を10分キャッシュする
            // （閲覧ページは全応募者を自動照合するので、閲覧者が増えるほど効果が大きい）
            const pgCacheKey = 'member:' + String(dia_cd).trim() + '|' + String(salonCode || '').trim() + '|' + (bodyDate || '');
            const cachedBody = _cache.get(pgCacheKey);
            if (cachedBody && cachedBody.expires > Date.now()) {
                return { status: 200, headers: SECURITY_HEADERS, jsonBody: cachedBody.value };
            }

            // ⏱ どのステップで時間がかかっているか特定するためのログ
            const t0 = Date.now();
            context.log(`[diana-member] ▶ 開始`);

            const pool = getPgPool();
            context.log(`[diana-member] Pool取得: ${Date.now() - t0}ms`);

            // 実際に接続を確立してタイミングを計測
            const pgClient = await pool.connect();
            context.log(`[diana-member] DB接続確立: ${Date.now() - t0}ms`);
            pgClient.release();

            // ① customer_master から顧客情報を取得
            // transfer_delete_flag = 0（移籍・削除なし）のみ対象
            let custQuery = `
                SELECT
                    salon_code, diana_code,
                    last_name_kanji, first_name_kanji,
                    last_name_kana, first_name_kana,
                    birth_date, birth_date::text AS birth_ymd, registration_date,
                    gender,
                    transfer_delete_flag
                FROM ${schema}.customer_master
                WHERE transfer_delete_flag::text = '0'
            `;
            const params = [];

            // ダイアナコードで検索。サロンコードが指定された場合のみAND条件を追加する
            // （応募フォームからサロンコード欄を廃止したため、ダイアナコード単独でも照合できるようにしている）
            // ※前後の空白は無視して比較
            params.push(String(dia_cd).trim());
            custQuery += ` AND TRIM(diana_code::text) = $${params.length}`;
            if (salonCode) {
                params.push(String(salonCode).trim());
                custQuery += ` AND TRIM(salon_code::text) = $${params.length}`;
            }
            custQuery += ' LIMIT 1';

            context.log(`[diana-member] customer_masterクエリ開始: ${Date.now() - t0}ms`);
            const custResult = await pool.query(custQuery, params);
            context.log(`[diana-member] customer_masterクエリ完了: ${Date.now() - t0}ms 件数=${custResult.rows.length}`);
            if (custResult.rows.length === 0) {
                return { status: 404, headers: SECURITY_HEADERS, jsonBody: { error: '顧客データが見つかりません' } };
            }
            const cust = custResult.rows[0];

            // ①-2 member_tblからGP倶楽部・ボディチェック情報を取得
            let member = null;
            try {
                context.log(`[diana-member] member_tblクエリ開始: ${Date.now() - t0}ms`);
                const memberResult = await pool.query(`
                    SELECT
                        body_check_count,
                        last_body_check_date,
                        first_diagnosis_date,
                        registration_date AS member_registration_date,
                        gp_club_type,
                        gp_club_generation,
                        gp_club_expiration_date
                    FROM ${schema}.member_tbl
                    WHERE diana_cd::text = $1
                      AND delete_flag::text = '0'
                    LIMIT 1
                `, [String(cust.diana_code)]);
                if (memberResult.rows.length > 0) member = memberResult.rows[0];
                context.log(`[diana-member] member_tblクエリ完了: ${Date.now() - t0}ms`);
            } catch (e) {
                context.log(`[diana-member] member_tbl取得エラー: ${e.message}`);
            }

            // ② body_checkから採寸データ取得
            const bodyCheckQuery = `
                SELECT
                    "ダイアナコード", "チェック日", "採寸フラグ", "採寸フラグ名",
                    "体重", "トップバスト", "アンダーバスト", "ウエスト",
                    "ミドルヒップ", "ヒップ",
                    "太もも左", "太もも右", "ふくらはぎ左", "ふくらはぎ右",
                    "アーム左", "アーム右", "体脂肪率", "PI", "BMI",
                    "チェック時身長", "チェック時年齢",
                    "サロン名", "氏名", "チーフ名",
                    "理想値_体重", "理想値_トップバスト", "理想値_アンダーバスト",
                    "理想値_ウエスト", "理想値_ミドルヒップ", "理想値_ヒップ",
                    "理想値_太もも左", "理想値_太もも右",
                    "理想値_ふくらはぎ左", "理想値_ふくらはぎ右",
                    "理想値_アーム左", "理想値_アーム右", "理想値_体脂肪率",
                    "理想値KEY性別"::text AS "理想値KEY性別", "理想値KEY年齢", "理想値KEY身長",
                    "チェック日"::text AS check_ymd, "生年月日"::text AS birth_ymd
                FROM ${schema}.body_check
                WHERE "ダイアナコード"::text = $1
                ORDER BY "チェック日" ASC
            `;
            context.log(`[diana-member] body_checkクエリ開始: ${Date.now() - t0}ms`);
            const bodyCheckResult = await pool.query(bodyCheckQuery, [String(cust.diana_code)]);
            context.log(`[diana-member] body_checkクエリ完了: ${Date.now() - t0}ms 件数=${bodyCheckResult.rows.length}`);
            const totalBodyCheck = bodyCheckResult.rows.length;
            // 基準日のあるコンテストは、基準日を過ぎたら基準日までの記録と基準日時点の理想値にする
            const based = applyBodyDate(bodyCheckResult.rows, bodyDate);
            if (based.warning) context.log(`[diana-member] 理想値を基準日時点に直せません: ${based.warning}`);
            const firstCheck = based.rows[0] || null;       // 初回
            const latestCheck = based.rows[based.rows.length - 1] || null; // 現在（最新）

            // サロン名（body_checkから取得）
            const salonName = bodyCheckResult.rows[totalBodyCheck - 1]?.['サロン名'] || firstCheck?.['サロン名'] || null;

            // ③ ダイアナ歴（member_tbl.registration_date = 実際の入会日 から計算）
            // customer_master.registration_date はデータ移行日等で不正確なため member_tbl を優先
            let dianaYears = null;
            const joinDate = member?.member_registration_date || cust.registration_date;
            if (joinDate) {
                const regDate = new Date(joinDate);
                const now = new Date();
                dianaYears = Math.floor((now - regDate) / (1000 * 60 * 60 * 24 * 365.25));
            }

            // 変化値を計算（現在 - 初回）
            const calcDiff = (field) => {
                const first = firstCheck?.[field];
                const latest = latestCheck?.[field];
                if (first == null || latest == null) return null;
                return Math.round((parseFloat(latest) - parseFloat(first)) * 10) / 10;
            };

            // 年齢・ボディチェックの回数と最終日も、基準日を適用したときは基準日時点のものにする
            let age = cust.birth_date ? Math.floor((new Date() - new Date(cust.birth_date)) / (1000 * 60 * 60 * 24 * 365.25)) : null;
            let bodyCheckCount = totalBodyCheck || member?.body_check_count || null;
            let lastBodyCheckDate = member?.last_body_check_date || null;
            if (based.asOf) {
                if (cust.birth_ymd) age = ageOn(cust.birth_ymd, based.asOf);
                if (totalBodyCheck > 0) {
                    bodyCheckCount = based.rows.length;
                    lastBodyCheckDate = latestCheck?.check_ymd || null;
                }
            }

            const responseBody = {
                    // 顧客情報（customer_masterから取得）
                    salon_code:        cust.salon_code,
                    salon_name:        salonName,
                    dia_cd:            cust.diana_code,
                    name_kanji:        (cust.last_name_kanji || '') + ' ' + (cust.first_name_kanji || ''),
                    name_kana:         (cust.last_name_kana  || '') + ' ' + (cust.first_name_kana  || ''),
                    b_day:             cust.birth_date,
                    gender:            cust.gender === '000' ? '女性' : cust.gender === '001' ? '男性' : null,
                    diana_years:       dianaYears,
                    age:               age,
                    registration_date: member?.member_registration_date || cust.registration_date,
                    // member_tblから取得（body_check_countは集計が最新BCを含まない場合があるため実レコード数を優先）
                    total_body_check:  bodyCheckCount,
                    last_body_check_date: lastBodyCheckDate,
                    first_diagnosis_date: member?.first_diagnosis_date || null,
                    gp_club_type:      member?.gp_club_type || null,
                    gp_club_generation: member?.gp_club_generation || null,
                    gp_club_expiration_date: member?.gp_club_expiration_date || null,
                    // 初回採寸
                    first_check_date:  firstCheck?.['チェック日'] || null,
                    first_height:      firstCheck?.['チェック時身長'] || null,
                    first_weight:      firstCheck?.['体重'] || null,
                    first_top_bust:    firstCheck?.['トップバスト'] || null,
                    first_under_bust:  firstCheck?.['アンダーバスト'] || null,
                    first_waist:       firstCheck?.['ウエスト'] || null,
                    first_mid_hip:     firstCheck?.['ミドルヒップ'] || null,
                    first_hip:         firstCheck?.['ヒップ'] || null,
                    first_thigh_l:     firstCheck?.['太もも左'] || null,
                    first_thigh_r:     firstCheck?.['太もも右'] || null,
                    first_calf_l:      firstCheck?.['ふくらはぎ左'] || null,
                    first_calf_r:      firstCheck?.['ふくらはぎ右'] || null,
                    first_arm_l:       firstCheck?.['アーム左'] || null,
                    first_arm_r:       firstCheck?.['アーム右'] || null,
                    first_fat:         firstCheck?.['体脂肪率'] || null,
                    first_bmi:         firstCheck?.['BMI'] || null,
                    first_pi:          firstCheck?.['PI'] || null,
                    first_age:         firstCheck?.['チェック時年齢'] || null,
                    // 現在採寸（最新）
                    latest_check_date: latestCheck?.['チェック日'] || null,
                    latest_height:     latestCheck?.['チェック時身長'] || null,
                    latest_weight:     latestCheck?.['体重'] || null,
                    latest_top_bust:   latestCheck?.['トップバスト'] || null,
                    latest_under_bust: latestCheck?.['アンダーバスト'] || null,
                    latest_waist:      latestCheck?.['ウエスト'] || null,
                    latest_mid_hip:    latestCheck?.['ミドルヒップ'] || null,
                    latest_hip:        latestCheck?.['ヒップ'] || null,
                    latest_thigh_l:    latestCheck?.['太もも左'] || null,
                    latest_thigh_r:    latestCheck?.['太もも右'] || null,
                    latest_calf_l:     latestCheck?.['ふくらはぎ左'] || null,
                    latest_calf_r:     latestCheck?.['ふくらはぎ右'] || null,
                    latest_arm_l:      latestCheck?.['アーム左'] || null,
                    latest_arm_r:      latestCheck?.['アーム右'] || null,
                    latest_fat:        latestCheck?.['体脂肪率'] || null,
                    latest_bmi:        latestCheck?.['BMI'] || null,
                    latest_pi:         latestCheck?.['PI'] || null,
                    latest_age:        latestCheck?.['チェック時年齢'] || null,
                    // 変化値（現在 - 初回）
                    diff_weight:       calcDiff('体重'),
                    diff_top_bust:     calcDiff('トップバスト'),
                    diff_under_bust:   calcDiff('アンダーバスト'),
                    diff_waist:        calcDiff('ウエスト'),
                    diff_mid_hip:      calcDiff('ミドルヒップ'),
                    diff_hip:          calcDiff('ヒップ'),
                    diff_thigh_l:      calcDiff('太もも左'),
                    diff_thigh_r:      calcDiff('太もも右'),
                    diff_calf_l:       calcDiff('ふくらはぎ左'),
                    diff_calf_r:       calcDiff('ふくらはぎ右'),
                    diff_arm_l:        calcDiff('アーム左'),
                    diff_arm_r:        calcDiff('アーム右'),
                    diff_fat:          calcDiff('体脂肪率'),
                    diff_bmi:          calcDiff('BMI'),
                    diff_pi:           calcDiff('PI'),
                    // 採寸の基準日（適用したときだけ）・そのときの年齢・理想値を直せなかったか
                    body_date:         based.asOf,
                    body_date_age:     based.age,
                    ideal_unadjusted:  !!based.warning,
                    // 理想値（最新チェックから取得）
                    ideal_weight:      latestCheck?.['理想値_体重'] || null,
                    ideal_top_bust:    latestCheck?.['理想値_トップバスト'] || null,
                    ideal_under_bust:  latestCheck?.['理想値_アンダーバスト'] || null,
                    ideal_waist:       latestCheck?.['理想値_ウエスト'] || null,
                    ideal_mid_hip:     latestCheck?.['理想値_ミドルヒップ'] || null,
                    ideal_hip:         latestCheck?.['理想値_ヒップ'] || null,
                    ideal_thigh_l:     latestCheck?.['理想値_太もも左'] || null,
                    ideal_thigh_r:     latestCheck?.['理想値_太もも右'] || null,
                    ideal_calf_l:      latestCheck?.['理想値_ふくらはぎ左'] || null,
                    ideal_calf_r:      latestCheck?.['理想値_ふくらはぎ右'] || null,
                    ideal_arm_l:       latestCheck?.['理想値_アーム左'] || null,
                    ideal_arm_r:       latestCheck?.['理想値_アーム右'] || null,
                    ideal_fat:         latestCheck?.['理想値_体脂肪率'] || null,
            };

            // 10分間キャッシュ（同じ応募者への繰り返し照会を減らす）
            _cache.set(pgCacheKey, { value: responseBody, expires: Date.now() + 10 * 60 * 1000 });

            return { status: 200, headers: SECURITY_HEADERS, jsonBody: responseBody };

        } catch (e) {
            context.log(`[diana-member] エラー: ${e.message}`);
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});
// ----------------------------------------------------
// ✏️ 【応募者の氏名・ダイアナコード・出場区分の修正】アワード閲覧ページの詳細画面から呼ばれる
// POST /api/contest-applicant
// body: { tenant, ids: [回答ID...], name, dia_cd, category? }
//   書き込む設問は、回答ごとにその回答のフォームの設問から選ぶ
//
// 応募時の入力誤りを直すため、氏名とダイアナコードの組み合わせを会員DB（customer_master）と
// 照合し、一致した場合だけ対象の回答（メンバー用・チーフ用・再提出分）をまとめて書き換える。
// 出場区分は会員DBに正解が無いため照合せず、設問の選択肢にある値だけ受け付ける（省略時は変更しない）。
// 出場区分の設問が無いフォームの回答には書き込まない。
// 返す status: ok / notfound（コードが無い）/ mismatch（氏名が一致しない）/ invalid / unavailable
// ----------------------------------------------------

// 比較用：全角・半角をそろえ、空白・中黒を除き、カタカナをひらがなにする
function normalizePersonName(v) {
    return String(v == null ? '' : v)
        .normalize('NFKC')
        .replace(/[\s　・･]/g, '')
        .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
        .toLowerCase();
}

// ダイアナコード：全角・半角をそろえ、数字以外（空白・ハイフンなど）を除く
function normalizeDianaCode(v) {
    return String(v == null ? '' : v).normalize('NFKC').replace(/[^0-9]/g, '');
}

// 回答のフォームから、氏名・ダイアナコード・出場区分の設問を探す（優先度順。ふりがなは氏名に含めない）
function findApplicantQuestions(survey) {
    const qs = (survey && survey.questions) || [];
    const find = (keywords) => {
        for (const kw of keywords) {
            const q = qs.find(x => String(x.label || '').includes(kw) && !String(x.label || '').includes('ふりがな'));
            if (q) return q;
        }
        return null;
    };
    return {
        nameQ: find(['応募者氏名', '氏名']),
        codeQ: find(['応募者 ダイアナコード', 'ダイアナコード']),
        categoryQ: find(['出場区分'])
    };
}

app.http('contestApplicant', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'contest-applicant',
    handler: async (request, context) => {
        try {
            const tokenDoc = await getTokenDoc(request.headers.get('x-admin-token'));
            if (!tokenDoc) return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: '認証が必要です' } };
            if ((tokenDoc.role || 'admin') !== 'admin') {
                return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'この操作は許可されていません' } };
            }

            const body = await request.json().catch(() => ({}));
            const { tenant, ids } = body;
            if (!tenant || !Array.isArray(ids) || ids.length === 0) {
                return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'tenant, ids は必須です' } };
            }

            const code = normalizeDianaCode(body.dia_cd);
            const name = formatPersonName(body.name || '', false);
            const inputName = normalizePersonName(name);
            if (!/^\d{4,12}$/.test(code) || !inputName) return secureJson({ status: 'invalid' });
            // 出場区分は変更するときだけ送られる（省略時はそのまま）
            const category = (body.category != null && String(body.category).trim() !== '') ? String(body.category).trim() : null;

            // ---- 対象の回答と、それぞれが回答したフォームの設問を調べる ----
            // 書き込む設問は回答ごとに、その回答のフォームから選ぶ
            // （同じコンテストに別のフォームがあっても、そのフォームの設問には書き込まない）
            const container = await getContainer();
            const defCache = {};
            const plans = [];
            for (const id of ids) {
                let doc = null;
                try { ({ resource: doc } = await container.item(String(id), tenant).read()); } catch (e) {}
                if (!doc || doc.docType !== 'survey_response' || doc.isDeleted) continue;
                if (!(doc.surveyId in defCache)) {
                    let def = null;
                    try { ({ resource: def } = await container.item(doc.surveyId, tenant).read()); } catch (e) {}
                    defCache[doc.surveyId] = def || null;
                }
                const qs = findApplicantQuestions(defCache[doc.surveyId]);
                if (!qs.nameQ || !qs.codeQ) continue;
                plans.push({ doc, qs });
            }
            if (plans.length === 0) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: '氏名とダイアナコードの設問がある回答が見つかりません' } };

            // 出場区分：設問のある回答について、選択肢にある値か確かめる
            if (category !== null) {
                const withCategory = plans.filter(p => p.qs.categoryQ);
                const ok = withCategory.length > 0 && withCategory.every(p => (p.qs.categoryQ.options || []).map(String).includes(category));
                if (!ok) return secureJson({ status: 'invalid' });
            }

            if (!process.env.PG_HOST) return secureJson({ status: 'unavailable' });

            // ---- 会員DBと照合（漢字・カナのどちらで入力しても一致とみなす）----
            const schema = process.env.PG_SCHEMA || 'public';
            const { rows } = await getPgPool().query(
                `SELECT last_name_kanji, first_name_kanji, last_name_kana, first_name_kana
                 FROM ${schema}.customer_master
                 WHERE transfer_delete_flag::text = '0' AND TRIM(diana_code::text) = $1`,
                [code]
            );
            if (rows.length === 0) return secureJson({ status: 'notfound' });
            const hit = rows.some(r =>
                normalizePersonName((r.last_name_kanji || '') + (r.first_name_kanji || '')) === inputName ||
                normalizePersonName((r.last_name_kana  || '') + (r.first_name_kana  || '')) === inputName
            );
            if (!hit) return secureJson({ status: 'mismatch' });

            // ---- 対象の回答を書き換える（修正履歴を残す）----
            const categoryQids = [...new Set(plans.filter(p => p.qs.categoryQ).map(p => p.qs.categoryQ.id))];
            const editedBy = tokenDoc.userName || tokenDoc.userEmail || '';
            const now = new Date().toISOString();
            let updated = 0;
            for (const { doc, qs } of plans) {
                doc.answers = doc.answers || {};
                const fields = {};
                const edits = [[qs.nameQ.id, name], [qs.codeQ.id, code]];
                // 出場区分：フォームに設問がある回答と、同じ設問の回答をすでに持っている回答（メンバー用など）に書き込む
                if (category !== null) {
                    const cq = qs.categoryQ ? qs.categoryQ.id : categoryQids.find(id => id in doc.answers);
                    if (cq) edits.push([cq, category]);
                }
                edits.forEach(([qid, v]) => {
                    if (doc.answers[qid] !== v) fields[qid] = { before: doc.answers[qid] ?? null, after: v };
                    doc.answers[qid] = v;
                });
                if (Object.keys(fields).length === 0) continue;
                doc.updatedAt = now;
                doc.editHistory = doc.editHistory || [];
                doc.editHistory.push({ editedAt: now, editedBy, fields });
                await container.item(doc.id, tenant).replace(doc);
                updated++;
            }
            clearCache('contest:');   // チーフ用画面にも修正をすぐ反映する
            context.log(`[応募者修正] tenant=${tenant} ids=${ids.join(',')} updated=${updated} by=${editedBy}`);
            return secureJson({ status: 'ok', updated, name, dia_cd: code, category });
        } catch (e) {
            context.log(`[contest-applicant] エラー: ${e.message}`);
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// ----------------------------------------------------
// 🎫 【応募資格の確認】次年度エントリー用フォームの送信前に呼ばれる
// POST /api/entry-check   body: { surveyId, dia_cd, name }
//
// 氏名とダイアナコードの組み合わせで会員DBの採寸情報（body_check）を探し、
// 初回採寸の体重が理想体重の ratio 倍以上なら応募できる。
//   ・初回採寸の体重：最も古いボディチェックの「体重」
//   ・理想体重：最新のボディチェックの「理想値_体重」（応募一覧（本部用）の採寸表の理想値と同じ）
// 返す status: ok / notfound（会員が見つからない）/ nodata（採寸情報が無い）
//             / unknown（体重・理想体重が記録されておらず判定できない）/ ineligible（条件を満たさない）
//             / invalid / unavailable / skip（確認の対象外のフォーム）/ error
//
// ⚠️ 公開ページ（未認証）から呼ばれるため、合否のみ返す（氏名・体重などは返さない）
//    gp-check と同じ照会回数の制限を共有する
// ----------------------------------------------------

// 応募資格の確認が必要なフォーム（アンケートID → 条件）
const ENTRY_WEIGHT_CHECK = {
    'survey_380f2d9c-a52d-458b-81b1-18fd753e34d7': { ratio: 1.4 }   // 次年度エントリー用フォーム
};

const ENTRY_CHECK_MESSAGES = {
    notfound:   '氏名とダイアナコードの組み合わせに一致する会員が見つかりません。入力内容をご確認ください。',
    nodata:     '採寸情報が登録されていないため、応募できません。',
    unknown:    '採寸情報に体重または理想体重が記録されていないため、応募条件を確認できません。',
    ineligible: '応募条件（初回採寸の体重が理想体重の1.4倍以上）を満たしていないため、応募できません。',
    invalid:    '氏名とダイアナコードを正しく入力してください。'
};

// アンケートから確認に使う設問（氏名・ダイアナコード）を探す
function findEntryCheckQuestions(survey) {
    const qs = (survey && survey.questions) || [];
    const codeQ = qs.find(q => String(q.label || '').includes('ダイアナコード'));
    const nameQ = qs.find(q => String(q.label || '').includes('氏名') && !String(q.label || '').includes('ふりがな'));
    return (codeQ && nameQ) ? { codeQ, nameQ } : null;
}

// 確認の本体（応募の保存時にも同じ判定を使う）
async function checkEntryEligibility(diaCd, name, ratio) {
    const code = normalizeDianaCode(diaCd);
    const input = normalizePersonName(name);
    if (!/^\d{4,12}$/.test(code) || !input) return 'invalid';
    if (!process.env.PG_HOST) return 'unavailable';

    const schema = process.env.PG_SCHEMA || 'public';
    const pool = getPgPool();

    // ① 会員：氏名（漢字・カナのどちらでも可）とダイアナコードの組み合わせ
    const cust = await pool.query(
        `SELECT TRIM(diana_code::text) AS diana_code,
                last_name_kanji, first_name_kanji, last_name_kana, first_name_kana
         FROM ${schema}.customer_master
         WHERE transfer_delete_flag::text = '0' AND TRIM(diana_code::text) = $1`,
        [code]
    );
    const hit = cust.rows.find(r =>
        normalizePersonName((r.last_name_kanji || '') + (r.first_name_kanji || '')) === input ||
        normalizePersonName((r.last_name_kana  || '') + (r.first_name_kana  || '')) === input
    );
    if (!hit) return 'notfound';

    // ② 採寸情報（応募一覧（本部用）の採寸表と同じく、チェック日の古い順）
    const bc = await pool.query(
        `SELECT "体重", "理想値_体重"
         FROM ${schema}.body_check
         WHERE "ダイアナコード"::text = $1
         ORDER BY "チェック日" ASC`,
        [hit.diana_code]
    );
    if (bc.rows.length === 0) return 'nodata';

    // ③ 初回採寸の体重と理想体重を比べる
    const first = parseFloat(bc.rows[0]['体重']);
    const ideal = parseFloat(bc.rows[bc.rows.length - 1]['理想値_体重']);
    if (!(first > 0) || !(ideal > 0)) return 'unknown';
    // 小数の誤差で境界（ちょうど1.4倍）を落とさないよう、0.01kg単位に丸めて比べる
    const threshold = Math.round(ideal * ratio * 100) / 100;
    return first >= threshold ? 'ok' : 'ineligible';
}

app.http('entryCheck', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'entry-check',
    handler: async (request, context) => {
        const ip = request.headers.get('x-forwarded-for') || 'unknown';
        try {
            const body = await request.json().catch(() => ({}));
            const rule = ENTRY_WEIGHT_CHECK[String(body.surveyId || '')];
            if (!rule) return secureJson({ status: 'skip' });
            // 1分あたり20回まで（gp-check と共有）
            if (!checkRateLimit(ip, 20, 60 * 1000)) {
                return { status: 429, headers: SECURITY_HEADERS, jsonBody: { error: '照会が多すぎます。しばらく待ってからお試しください。' } };
            }

            const status = await checkEntryEligibility(body.dia_cd, body.name, rule.ratio);

            // 照会履歴を記録（異常な連続照会を後から検知できるようにする）
            try {
                const container = await getContainer();
                await container.items.create({
                    id: crypto.randomUUID(),
                    docType: 'access_log',
                    tenant: 'diana',
                    app: 'entry-check',
                    surveyId: body.surveyId,
                    result: status,
                    ip,
                    createdAt: new Date().toISOString()
                }).catch(() => {});
            } catch (e) {}

            return secureJson({ status, message: ENTRY_CHECK_MESSAGES[status] || '' });
        } catch (e) {
            context.log('[entry-check] エラー: ' + e.message);
            return secureJson({ status: 'error' });
        }
    }
});

// ====================================================
// 🏅 出場者データ 審査シート
//
// ・社員ページ（/contest-judge-admin）：Excelを取り込み、会員DBの値を埋めて公開する。
//   入れるのは全社連絡用グループの社員だけ（POST /api/judge-admin-auth でトークンを発行）
// ・審査員ページ（/contest-judge）：共通パスフレーズ（環境変数 JUDGE_PASSPHRASE）と
//   審査員の名前でログインし、公開中の大会の出場者に審査マークを付ける
//
// Cosmos DB のドキュメント（パーティションキー tenant = 'judge'）
//   judge_contest：大会（公開した時点の表の行を丸ごと持つ）
//   judge_current：審査員ページに出す大会（id: 'judge_current'）
//   judge_mark   ：審査マーク（大会 × 審査員 × 出場者で1件）
// ====================================================
const judgeSheet = require('../judge-sheet');
const JUDGE_PK = 'judge';
const JUDGE_ADMIN_GROUP = '84b52c84-a162-43e0-a4be-30bc13ff36b0';   // 全社連絡用
const JUDGE_MARKS = ['✿', '◎', '○', '●', '△'];

// パスフレーズ：大文字・小文字、全角・半角、空白の違いは区別しない
function normalizePassphrase(v) {
    return String(v == null ? '' : v).normalize('NFKC').replace(/\s/g, '').toLowerCase();
}
// 審査員の名前：空白、全角・半角、ひらがな・カタカナの違いは同じ人として扱う
function judgeKeyOf(name) {
    return String(name == null ? '' : name).normalize('NFKC')
        .replace(/[\s　・･]/g, '')
        .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
        .toLowerCase();
}
const judgeHash = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

// パスフレーズの入力間違いの回数（IPごと。10分に20回まで）
// 会場では審査員全員が同じ回線（同じIP）から入るため、少なすぎると全員が締め出される
const _judgeFails = new Map();
function judgeLocked(ip) {
    const r = _judgeFails.get(ip);
    return !!(r && r.count >= 20 && r.resetAt > Date.now());
}
function judgeFailed(ip) {
    const now = Date.now();
    const r = _judgeFails.get(ip);
    if (!r || r.resetAt < now) _judgeFails.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000 });
    else r.count++;
    if (_judgeFails.size > 5000) _judgeFails.clear();
}

async function judgeLog(result, ip, meta) {
    try {
        const container = await getContainer();
        await container.items.create(Object.assign({
            id: crypto.randomUUID(), docType: 'access_log', tenant: 'judge', app: 'contest-judge',
            result, ip, createdAt: new Date().toISOString()
        }, meta || {})).catch(() => {});
    } catch (e) {}
}

async function judgeRead(container, id) {
    try { const { resource } = await container.item(id, JUDGE_PK).read(); return resource || null; }
    catch (e) { if (e.code === 404) return null; throw e; }
}
async function judgeCurrentContest(container) {
    const cur = await judgeRead(container, 'judge_current');
    return cur && cur.contestId ? judgeRead(container, cur.contestId) : null;
}
// 別名（社員ページで1つにまとめた名前）をたどって、審査員のキーを決める
function resolveJudgeKey(contest, key) {
    const aliases = (contest && contest.judgeAliases) || {};
    let k = key, guard = 0;
    while (aliases[k] && guard++ < 10) k = aliases[k];
    return k;
}
async function judgeMarksOf(container, contestId, judgeKey) {
    const q = judgeKey
        ? { query: "SELECT * FROM c WHERE c.tenant = 'judge' AND c.docType = 'judge_mark' AND c.contestId = @c AND c.judgeKey = @k",
            parameters: [{ name: '@c', value: contestId }, { name: '@k', value: judgeKey }] }
        : { query: "SELECT * FROM c WHERE c.tenant = 'judge' AND c.docType = 'judge_mark' AND c.contestId = @c",
            parameters: [{ name: '@c', value: contestId }] };
    const { resources } = await container.items.query(q, { partitionKey: JUDGE_PK }).fetchAll();
    return resources || [];
}
// 審査員・社員に返す大会の情報（ダイアナコードなどは除く）
function judgeContestMeta(c) {
    return {
        id: c.id, name: c.name, contestDate: c.contestDate, periodFrom: c.periodFrom, periodTo: c.periodTo,
        publishedAt: c.publishedAt, publishedBy: c.publishedBy, updatedAt: c.updatedAt || null,
        fileName: c.fileName || '', count: (c.rows || []).length
    };
}
function judgeSheetBody(c) {
    return {
        contest: judgeContestMeta(c),
        columns: c.columns || [],
        products: c.products || [],
        rows: judgeSheet.toJudgeRows(c.rows)
    };
}

async function judgeTokenDoc(request, roles) {
    const doc = await getTokenDoc(request.headers.get('x-admin-token'));
    if (!doc || roles.indexOf(doc.role) < 0) return null;
    return doc;
}
const judgeUnauthorized = () => ({ status: 401, headers: SECURITY_HEADERS, jsonBody: { error: 'ログインし直してください' } });

// ----------------------------------------------------
// 🔐 審査員ログイン　POST /api/judge-auth  body: { passphrase, name }
// ----------------------------------------------------
app.http('judgeAuth', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'judge-auth',
    handler: async (request, context) => {
        const ip = request.headers.get('x-forwarded-for') || 'unknown';
        try {
            if (judgeLocked(ip)) {
                return { status: 429, headers: SECURITY_HEADERS, jsonBody: { error: 'パスワードの入力間違いが続いたため、10分ほど受け付けません。時間をおいてからお試しください。' } };
            }
            const secret = normalizePassphrase(process.env.JUDGE_PASSPHRASE);
            if (!secret) return { status: 503, headers: SECURITY_HEADERS, jsonBody: { error: 'パスワードがまだ設定されていません。主催者にお問い合わせください。' } };

            const body = await request.json().catch(() => ({}));
            const name = String(body.name || '').normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 40);
            const key = judgeKeyOf(name);
            if (!key) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'お名前を入力してください。' } };

            const a = crypto.createHash('sha256').update(normalizePassphrase(body.passphrase)).digest();
            const b = crypto.createHash('sha256').update(secret).digest();
            if (!crypto.timingSafeEqual(a, b)) {
                judgeFailed(ip);
                await judgeLog('failure', ip, { userName: name });
                return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: 'パスワードが違います。' } };
            }
            _judgeFails.delete(ip);
            const token = await issueScopedToken({ role: 'judge', judgeKey: key, userName: name });
            await judgeLog('success', ip, { userName: name, role: 'judge' });
            return secureJson({ token, name });
        } catch (e) {
            context.log('[judge-auth] エラー: ' + e.message);
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: 'ログインできませんでした。時間をおいてからお試しください。' } };
        }
    }
});

// ----------------------------------------------------
// 📋 審査シートの取得（審査員）　GET /api/judge-sheet
// 公開中の大会の表と、ログインした審査員が付けた審査マークを返す
// ----------------------------------------------------
app.http('judgeSheetGet', {
    methods: ['GET'],
    authLevel: 'anonymous',
    route: 'judge-sheet',
    handler: async (request, context) => {
        try {
            const tok = await judgeTokenDoc(request, ['judge']);
            if (!tok) return judgeUnauthorized();
            const container = await getContainer();
            const contest = await judgeCurrentContest(container);
            if (!contest) return secureJson({ contest: null, name: tok.userName });
            const key = resolveJudgeKey(contest, tok.judgeKey);
            const marks = {};
            (await judgeMarksOf(container, contest.id, key)).forEach(m => { if (m.mark) marks[m.rowKey] = m.mark; });
            return secureJson(Object.assign(judgeSheetBody(contest), { marks, name: tok.userName }));
        } catch (e) {
            context.log('[judge-sheet] エラー: ' + e.message);
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: '読み込めませんでした。' } };
        }
    }
});

// ----------------------------------------------------
// ✿ 審査マークの保存（審査員）　POST /api/judge-mark  body: { contestId, marks: { 行のキー: マーク } }
// まとめて送れるようにしている（回線が切れていた間の分を、つながったときに送り直すため）
// ----------------------------------------------------
app.http('judgeMark', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'judge-mark',
    handler: async (request, context) => {
        try {
            const tok = await judgeTokenDoc(request, ['judge']);
            if (!tok) return judgeUnauthorized();
            const body = await request.json().catch(() => ({}));
            const container = await getContainer();
            const contest = await judgeCurrentContest(container);
            if (!contest || contest.id !== body.contestId) {
                return { status: 409, headers: SECURITY_HEADERS, jsonBody: { error: '公開中の大会が切り替わりました。画面を読み込み直してください。' } };
            }
            const valid = new Set((contest.rows || []).map(r => r.key));
            const entries = Object.entries(body.marks || {}).slice(0, 1000);
            const key = resolveJudgeKey(contest, tok.judgeKey);
            const now = new Date().toISOString();
            let saved = 0;
            for (const [rowKey, mark] of entries) {
                if (!valid.has(rowKey)) continue;
                const m = JUDGE_MARKS.indexOf(mark) >= 0 ? mark : '';
                await container.items.upsert({
                    id: `judgemark_${contest.id}_${judgeHash(key)}_${rowKey}`,
                    tenant: JUDGE_PK, docType: 'judge_mark',
                    contestId: contest.id, judgeKey: key, judgeName: tok.userName,
                    rowKey, mark: m, updatedAt: now
                });
                saved++;
            }
            return secureJson({ saved });
        } catch (e) {
            context.log('[judge-mark] エラー: ' + e.message);
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: '保存できませんでした。' } };
        }
    }
});

// ----------------------------------------------------
// 🔐 社員ページのログイン　POST /api/judge-admin-auth  body: { idToken, accessToken }
// DSHテナントのIDトークンを検証し、全社連絡用グループに入っている人にだけトークンを発行する
// ----------------------------------------------------
app.http('judgeAdminAuth', {
    methods: ['POST'],
    authLevel: 'anonymous',
    route: 'judge-admin-auth',
    handler: async (request, context) => {
        const ip = request.headers.get('x-forwarded-for') || 'unknown';
        try {
            const body = await request.json().catch(() => ({}));
            if (!body.idToken) return { status: 400, headers: SECURITY_HEADERS, jsonBody: { error: 'idToken は必須です' } };
            let payload;
            try {
                payload = await verifyIdToken(body.idToken, DSH_METADATA_URL, DSH_ISSUERS, DSH_CLIENT_ID);
            } catch (e) {
                await judgeLog('failure', ip, { userName: 'unknown（検証失敗）', role: 'judge_admin', error: e.message });
                return { status: 401, headers: SECURITY_HEADERS, jsonBody: { error: 'トークンの検証に失敗しました' } };
            }
            const userName  = payload.name || payload.preferred_username || 'unknown';
            const userEmail = payload.preferred_username || payload.upn || 'unknown';
            let groups = [];
            if (body.accessToken) {
                try {
                    const g = await fetch('https://graph.microsoft.com/v1.0/me/memberOf?$select=id', { headers: { Authorization: 'Bearer ' + body.accessToken } });
                    if (g.ok) groups = ((await g.json()).value || []).map(x => x.id);
                } catch (e) { context.log('[judge-admin-auth] Graph error: ' + e.message); }
            }
            if (groups.indexOf(JUDGE_ADMIN_GROUP) < 0) {
                await judgeLog('forbidden', ip, { userName, userEmail, role: 'judge_admin', error: 'グループ未所属' });
                return { status: 403, headers: SECURITY_HEADERS, jsonBody: { error: 'この画面へのアクセス権限がありません' } };
            }
            const token = await issueScopedToken({ role: 'judge_admin', userName, userEmail });
            await judgeLog('success', ip, { userName, userEmail, role: 'judge_admin' });
            return secureJson({ token, userName, portal: groups.includes(PORTAL_GROUP_ID) });
        } catch (e) {
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});

// 社員ページの入力（Excelの内容と日付）から表を組み立てる。同じ入力は10分間使い回す
async function judgeBuild(body) {
    const params = {
        contestDate: String(body.contestDate || ''),
        periodFrom: String(body.periodFrom || ''),
        periodTo: String(body.periodTo || '')
    };
    const input = { columns: body.columns, rows: body.rows };
    if (!process.env.PG_HOST) return { ok: false, errors: ['会員DBに接続できません。'] };
    const hash = crypto.createHash('sha256').update(JSON.stringify([input, params])).digest('hex');
    return cached('judge-build:' + hash, 10 * 60 * 1000, () =>
        judgeSheet.buildSheet(getPgPool(), process.env.PG_SCHEMA || 'public', input, params));
}
// 公開済みの大会の行から、組み立て直すための入力を作る（DBから取り直すとき）
function judgeInputOf(contest) {
    const cols = contest.columns || [];
    return {
        contestDate: contest.contestDate, periodFrom: contest.periodFrom, periodTo: contest.periodTo,
        columns: cols.map(c => ({ group: c.group, label: c.label })),
        rows: (contest.rows || []).map(r => ({ line: r.line, eno: r.eno, dia: r.dia, contest: r.contest, division: r.division, venue: r.venue, challenger: r.challenger ? '○' : '',
                                               x: cols.map(c => (r.x || {})[c.id]) }))
    };
}

// ----------------------------------------------------
// 🛠 社員ページの操作　/api/judge-admin/{action}
//   POST preview  … Excelの内容から表を組み立てて返す（保存しない）
//   POST publish  … 組み立てた表を公開する（mode: 'new' 新しい大会 / 'replace' 公開中の大会を差し替え）
//   POST refresh  … 公開中の大会の会員DBの値を取り直す
//   GET  contests … 大会の一覧
//   GET  results  … 大会の審査結果（?contestId=）
//   POST merge    … 審査員の名前を1つにまとめる（{ contestId, from: [キー], to: キー }）
// ----------------------------------------------------
app.http('judgeAdmin', {
    methods: ['GET', 'POST'],
    authLevel: 'anonymous',
    route: 'judge-admin/{action}',
    handler: async (request, context) => {
        try {
            const tok = await judgeTokenDoc(request, ['judge_admin']);
            if (!tok) return judgeUnauthorized();
            const action = request.params.action;
            const container = await getContainer();
            const by = tok.userName || tok.userEmail || '';
            const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};

            if (action === 'preview' && request.method === 'POST') {
                const r = await judgeBuild(body);
                if (!r.ok) return secureJson({ ok: false, errors: r.errors, warnings: r.warnings || [] });
                return secureJson({ ok: true, columns: r.columns, products: r.products, warnings: r.warnings,
                    rows: r.rows.map(x => { const { dia, ...rest } = x; return rest; }) });
            }

            if (action === 'publish' && request.method === 'POST') {
                const name = String(body.name || '').trim().slice(0, 80);
                if (!name) return secureJson({ ok: false, errors: ['大会名を入力してください。'] });
                const r = await judgeBuild(body);
                if (!r.ok) return secureJson({ ok: false, errors: r.errors });
                const now = new Date().toISOString();
                let contest;
                if (body.mode === 'replace') {
                    contest = await judgeCurrentContest(container);
                    if (!contest) return secureJson({ ok: false, errors: ['差し替える大会がありません。新しい大会として公開してください。'] });
                    contest.history = (contest.history || []).concat([{ at: now, by, fileName: contest.fileName, count: (contest.rows || []).length }]).slice(-20);
                } else {
                    contest = { id: 'judgecontest_' + crypto.randomUUID(), tenant: JUDGE_PK, docType: 'judge_contest',
                                publishedAt: now, publishedBy: by, judgeAliases: {} };
                }
                Object.assign(contest, {
                    name, contestDate: body.contestDate, periodFrom: body.periodFrom, periodTo: body.periodTo,
                    fileName: String(body.fileName || '').slice(0, 200),
                    columns: r.columns, products: r.products, rows: r.rows,
                    updatedAt: now, updatedBy: by
                });
                await container.items.upsert(contest);
                await container.items.upsert({ id: 'judge_current', tenant: JUDGE_PK, docType: 'judge_current', contestId: contest.id, updatedAt: now, updatedBy: by });
                context.log(`[judge-admin] 公開 ${contest.id} ${name} ${r.rows.length}人 by=${by}`);
                return secureJson({ ok: true, contest: judgeContestMeta(contest) });
            }

            if (action === 'refresh' && request.method === 'POST') {
                const contest = await judgeCurrentContest(container);
                if (!contest) return secureJson({ ok: false, errors: ['公開中の大会がありません。'] });
                const input = judgeInputOf(contest);
                const r = await judgeSheet.buildSheet(getPgPool(), process.env.PG_SCHEMA || 'public', input, input);
                if (!r.ok) return secureJson({ ok: false, errors: r.errors });
                const now = new Date().toISOString();
                Object.assign(contest, { columns: r.columns, products: r.products, rows: r.rows, updatedAt: now, updatedBy: by, refreshedAt: now });
                await container.items.upsert(contest);
                return secureJson({ ok: true, contest: judgeContestMeta(contest), warnings: r.warnings });
            }

            if (action === 'contests' && request.method === 'GET') {
                const { resources } = await container.items.query({
                    query: "SELECT c.id, c.name, c.contestDate, c.periodFrom, c.periodTo, c.publishedAt, c.publishedBy, c.updatedAt, c.fileName, ARRAY_LENGTH(c.rows) AS count FROM c WHERE c.tenant = 'judge' AND c.docType = 'judge_contest' ORDER BY c.publishedAt DESC"
                }, { partitionKey: JUDGE_PK }).fetchAll();
                const cur = await judgeRead(container, 'judge_current');
                return secureJson({ currentId: cur ? cur.contestId : null, contests: resources || [] });
            }

            if (action === 'results' && request.method === 'GET') {
                const id = new URL(request.url).searchParams.get('contestId');
                const contest = id ? await judgeRead(container, id) : await judgeCurrentContest(container);
                if (!contest || contest.docType !== 'judge_contest') return secureJson({ contest: null });
                const marks = await judgeMarksOf(container, contest.id);
                const judges = {};
                marks.forEach(m => {
                    const k = resolveJudgeKey(contest, m.judgeKey);
                    if (!judges[k]) judges[k] = { key: k, name: m.judgeName, updatedAt: m.updatedAt, marks: {} };
                    const j = judges[k];
                    // 同じ出場者に複数のマークがあるとき（名前をまとめた直後など）は新しいほうを使う
                    const prev = j.marks[m.rowKey];
                    if (!prev || prev.at < m.updatedAt) j.marks[m.rowKey] = { mark: m.mark, at: m.updatedAt };
                    if (m.updatedAt > j.updatedAt) { j.updatedAt = m.updatedAt; if (m.judgeKey === k) j.name = m.judgeName; }
                });
                const list = Object.values(judges).map(j => ({
                    key: j.key, name: j.name, updatedAt: j.updatedAt,
                    marks: Object.fromEntries(Object.entries(j.marks).filter(([, v]) => v.mark).map(([k, v]) => [k, v.mark]))
                })).sort((a, b) => a.name.localeCompare(b.name, 'ja'));
                return secureJson({
                    contest: judgeContestMeta(contest),
                    rows: (contest.rows || []).map(r => ({ key: r.key, eno: r.eno, contest: r.contest, venue: r.venue || '', division: r.division || '', name: r.name, salon: r.salon })),
                    judges: list
                });
            }

            if (action === 'merge' && request.method === 'POST') {
                const contest = await judgeRead(container, String(body.contestId || ''));
                if (!contest || contest.docType !== 'judge_contest') return secureJson({ ok: false, errors: ['大会が見つかりません。'] });
                const to = String(body.to || '');
                const from = (Array.isArray(body.from) ? body.from : []).map(String).filter(k => k && k !== to);
                if (!to || !from.length) return secureJson({ ok: false, errors: ['まとめる名前を2つ以上選んでください。'] });
                const marks = await judgeMarksOf(container, contest.id);
                const target = marks.filter(m => resolveJudgeKey(contest, m.judgeKey) === to);
                const toName = (target.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0] || {}).judgeName || to;
                const best = new Map(target.map(m => [m.rowKey, m]));
                for (const m of marks.filter(x => from.indexOf(resolveJudgeKey(contest, x.judgeKey)) >= 0)) {
                    const cur = best.get(m.rowKey);
                    if (!cur || (cur.updatedAt || '') < (m.updatedAt || '')) {
                        await container.items.upsert({
                            id: `judgemark_${contest.id}_${judgeHash(to)}_${m.rowKey}`, tenant: JUDGE_PK, docType: 'judge_mark',
                            contestId: contest.id, judgeKey: to, judgeName: toName, rowKey: m.rowKey, mark: m.mark,
                            updatedAt: m.updatedAt, mergedFrom: m.judgeKey
                        });
                        best.set(m.rowKey, m);
                    }
                    await container.item(m.id, JUDGE_PK).delete().catch(() => {});
                }
                contest.judgeAliases = contest.judgeAliases || {};
                from.forEach(k => { contest.judgeAliases[k] = to; });
                contest.mergeHistory = (contest.mergeHistory || []).concat([{ at: new Date().toISOString(), by, from, to }]).slice(-50);
                await container.items.upsert(contest);
                return secureJson({ ok: true });
            }

            return { status: 404, headers: SECURITY_HEADERS, jsonBody: { error: '不明な操作です' } };
        } catch (e) {
            context.log('[judge-admin] エラー: ' + e.message);
            return { status: 500, headers: SECURITY_HEADERS, jsonBody: { error: e.message } };
        }
    }
});
