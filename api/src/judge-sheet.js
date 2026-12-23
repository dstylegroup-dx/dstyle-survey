// ====================================================
// 🏅 出場者データ 審査シート：Excelの行と会員DBから、表の行を組み立てる
//
// 呼び出し元：src/functions/index.js（judge-admin/preview・publish・refresh）
// DBの読み取りだけを行い、書き込みはしない。
// ====================================================
const crypto = require('crypto');

// DBから出す商品購入金額
// 判定には l2_tableau.orders_history の大分類・中分類を使う（半角カナ）
//   major：大分類の番号（"10-体型補整下着" の "10"）
//   mid  ：中分類の名前から大分類の部分を除いたもの（"10-ﾀﾞｲｱｼﾞｪﾝﾇ" など）
//   code ：品番（インソールは分類では見分けられないため、品番で判定する）
// インソールの品番（指定いただいたもの＋同じ商品の旧品番。サロン向けサンプル・備品は含めない）
const INSOLE_CODES = new Set([
    '00I69', '00I70',                   // ディアンジェ インソール 1st・2nd（インソールセット 0AM の中身）
    '00I71', '00I72', '00I73',          // インソール 2nd 追加購入
    '00Q53',                            // スポーツインソール
    '00F93', '00F94',                   // 旧品番：ディアンジェ インソール 1st・2nd
    '00G39', '00G40', '00G41',          // 旧品番：インソール 2nd 追加購入
    '0V831', '0V832', '0V833', '0V834', '0V835', '0V836'   // 旧品番：ディアンジェ インソール
]);
const INSOLE_COURSES = new Set(['0AM']);   // ディアンジェ インソールセット
const PRODUCTS = [
    { label: 'ダイアジェンヌ',         test: (major, mid) => major === '10' && (/ﾀﾞｲｱｼﾞｪﾝﾇ|ﾅｲﾄｼﾞｪﾝﾇ/.test(mid) || /^(11|15)-/.test(mid)) }, // 毎年のコレクション（11-・15-）とナイトジェンヌを含む
    { label: 'リセシリーズ',           test: (major, mid) => major === '10' && /ﾘｾ/.test(mid) },
    { label: 'ピュアグランデ',         test: (major, mid) => major === '20' && /ﾋﾟｭｱｸﾞﾗﾝﾃﾞ/.test(mid) },                               // スポット品・オープントゥなどを含む
    { label: 'バンテージ',             test: (major, mid) => major === '20' && /ﾊﾞﾝﾃｰｼﾞ/.test(mid) },
    { label: 'ウエストニッパー',       test: (major, mid) => major === '20' && /ｳｴｽﾄﾆｯﾊﾟｰ/.test(mid) },
    { label: 'レッグニッパー',         test: (major, mid) => major === '20' && /ﾚｯｸﾞﾆｯﾊﾟｰ/.test(mid) },
    { label: 'セルディア',             test: (major, mid) => major === '30' && /^\d+-ｾﾙﾃﾞｨｱ$/.test(mid) },
    { label: 'ディエッタパーネ',       test: (major, mid) => major === '30' && /^\d+-ﾃﾞｨｴｯﾀﾊﾟｰﾈ$/.test(mid) },
    { label: 'リズミエット',           test: (major, mid) => major === '30' && /^\d+-ﾘｽﾞﾐｴｯﾄ$/.test(mid) },
    { label: 'バオグリーンファイバー', test: (major, mid) => major === '30' && /^\d+-ﾊﾞｵｸﾞﾘｰﾝ/.test(mid) },
    { label: 'ディアナージュ',         test: (major) => major === '50' },                                                          // 大分類「化粧品（ディアナージュ）」全体
    { label: 'ウィッグ',               test: (major) => major === '55' },                                                          // 大分類「ウィッグ」全体
    { label: 'インソール',             test: (major, mid, code) => INSOLE_CODES.has(code) },
    { label: 'ノエマプロシリーズ',     test: (major, mid) => /ﾉｴﾏ\s*ﾌﾟﾛ/.test(mid) },
    { label: 'プラチナ美ウォーター',   test: (major, mid) => /ﾌﾟﾗﾁﾅ美ｳｫｰﾀｰ/.test(mid) }
];
// 値引き・クーポンの分類（商品ごとの金額には含めない。合計には含める）
const DISCOUNT_MID = /値引|ｸｰﾎﾟﾝ|継続特典/;

const CONTESTS = [['プ', 'プロコン'], ['D', 'Dstyle'], ['M', 'メンズ']];
const FLAG_WORDS = ['○', '◯', '〇', '●', '✓', '✔', 'あり', '有', '×', '✕', '-', 'ー', '－', 'なし', '無'];
const NO_WORDS = ['×', '✕', '-', 'ー', '－', '0', 'なし', '無'];
// ○などの印：空欄と「×」「なし」などのほかは「あり」とみなす
const isYes = v => { const s = String(v == null ? '' : v).normalize('NFKC').trim(); return !!s && !NO_WORDS.includes(s); };
const LIMITS = { rows: 1000, cols: 60, text: 1000 };

// ---------------------------------------------------- 正規化
function normalizeDia(v) {
    const d = String(v == null ? '' : v).normalize('NFKC').replace(/[^0-9]/g, '');
    if (!d || d.length > 10) return '';
    return d.padStart(10, '0');   // Excelで先頭の0が消えても10桁にそろえる
}
function normalizeEno(v) {
    return String(v == null ? '' : v).normalize('NFKC').trim()
        .replace(/^m/, 'M').replace(/^d/, 'D').replace(/^ﾌﾟ/, 'プ')
        .replace(/\s+/g, '')
        .replace(/[ー－‐−―]/g, '-')
        .replace(/-0+(?=\d)/, '-');
}
// コンテスト区分：表記ゆれ（全角・半角、大文字・小文字）をそろえる。知らない値はそのまま返す
function normalizeContest(v) {
    const s = String(v == null ? '' : v).normalize('NFKC').trim();
    const hit = CONTESTS.find(c => c[1].toLowerCase() === s.toLowerCase());
    return hit ? hit[1] : s;
}
function parseEno(eno) {
    const m = String(eno || '').match(/^(プ|D|M)(\d+)-(\d+)$/);
    if (!m) return null;
    const c = CONTESTS.find(x => x[0] === m[1]);
    return { prefix: m[1], contest: c ? c[1] : '', decade: +m[2], serial: +m[3] };
}
// 審査員ページで行を見分けるキー（ダイアナコードそのものは審査員に渡さない）
function rowKey(dia) {
    return crypto.createHash('sha256').update('judge-row:' + dia).digest('hex').slice(0, 16);
}
function cellText(v) {
    return v == null ? '' : String(v).trim();
}
function detectKind(values) {
    const vs = values.map(v => String(v == null ? '' : v).trim()).filter(Boolean);
    if (!vs.length) return 'flag';
    if (vs.every(v => FLAG_WORDS.includes(v))) return 'flag';
    if (vs.every(v => !isNaN(Number(v.normalize('NFKC').replace(/[,，円人回\s]/g, ''))))) return 'num';
    return 'text';
}
function ageAt(birth, on) {
    const b = String(birth || '').slice(0, 10).split('-').map(Number);
    const d = String(on || '').slice(0, 10).split('-').map(Number);
    if (b.length !== 3 || d.length !== 3 || b.some(isNaN) || d.some(isNaN)) return null;
    let a = d[0] - b[0];
    if (d[1] < b[1] || (d[1] === b[1] && d[2] < b[2])) a--;
    return a;
}
function gradeText(v) {
    const s = String(v == null ? '' : v).trim();
    if (!s) return '';
    if (s === '010') return 'チーフ';
    const n = parseInt(s, 10);
    return isNaN(n) ? s : String(n);
}
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

// ---------------------------------------------------- 入力（Excelの内容）の検証
// input: { columns: [{ group, label }], rows: [{ eno, dia, contest, division, venue, x: [値...] }] }
//   eno（ナンバー）・contest（コンテスト区分）・division（出場区分）・venue（会場）・challenger（チャレンジャー）はExcelの決まった列
// 返す値: { columns: [{ id, group, label, kind }], rows: [{ eno, dia, contest, division, venue, x: { id: 値 } }], errors: [], warnings: [] }
function normalizeInput(input) {
    const errors = [], warnings = [];
    const cols = Array.isArray(input && input.columns) ? input.columns.slice(0, LIMITS.cols) : [];
    const rowsIn = Array.isArray(input && input.rows) ? input.rows : [];
    if (rowsIn.length > LIMITS.rows) errors.push(`出場者は${LIMITS.rows}人までです（${rowsIn.length}行あります）。`);

    const columns = cols.map((c, i) => ({
        id: 'x' + i,
        group: cellText(c && c.group).slice(0, 60),
        label: cellText(c && c.label).slice(0, 60) || ('列' + (i + 1))
    }));
    const seenDia = new Map(), seenEno = new Map();
    const rows = [];
    rowsIn.slice(0, LIMITS.rows).forEach((r, i) => {
        const line = (r && r.line) || (i + 1);
        const dia = normalizeDia(r && r.dia);
        const eno = cellText(r && r.eno).slice(0, 40);   // ナンバーはExcelに書かれたとおりに表示する
        if (!dia) { errors.push(`${line}行目：ダイアナコードが空欄か、10桁を超えています。`); return; }
        if (!eno) { errors.push(`${line}行目：ナンバーが空欄です。`); return; }
        // コンテスト区分：空欄ならナンバーの頭文字（プ・D・M）から決める
        let contest = normalizeContest(r && r.contest).slice(0, 40);
        if (!contest) { const info = parseEno(normalizeEno(eno)); contest = info ? info.contest : ''; }
        else if (!CONTESTS.some(c => c[1] === contest)) warnings.push(`${line}行目：コンテスト区分「${contest}」は、プロコン・Dstyle・メンズのどれでもありません。`);
        if (seenDia.has(dia)) errors.push(`${line}行目：ダイアナコードが${seenDia.get(dia)}行目と同じです。`);
        if (seenEno.has(eno)) errors.push(`${line}行目：ナンバー「${eno}」が${seenEno.get(eno)}行目と同じです。`);
        seenDia.set(dia, line); seenEno.set(eno, line);
        const x = {};
        columns.forEach((c, j) => {
            const v = Array.isArray(r.x) ? r.x[j] : undefined;
            const s = cellText(v).slice(0, LIMITS.text);
            if (s !== '') x[c.id] = s;
        });
        rows.push({
            eno, dia, contest, x, line,
            division: cellText(r && r.division).slice(0, 40),   // 出場区分（記録として持つだけで、審査員には出さない）
            venue: cellText(r && r.venue).slice(0, 60),
            challenger: isYes(r && r.challenger)   // チャレンジャーはDBにないので、Excelで印を付けてもらう
        });
    });
    columns.forEach(c => { c.kind = detectKind(rows.map(r => r.x[c.id])); });
    if (!rows.length && !errors.length) errors.push('出場者の行がありません。');
    return { columns, rows, errors, warnings };
}

// ---------------------------------------------------- 会員DBの読み取り
// params: { contestDate: 'YYYY-MM-DD', periodFrom: 'YYYY-MM-DD', periodTo: 'YYYY-MM-DD' }
async function fetchMemberData(pool, schema, codes, params) {
    const S = schema || 'public';
    const list = [...new Set(codes)];
    const [cust, lic, mem, bc, orders, refs] = await Promise.all([
        // salon_name：会員マスタのサロンコードから引いたサロン名（ボディチェックの記録がない人のサロン名に使う）
        pool.query(`SELECT c.diana_code AS dia, c.last_name_kanji, c.first_name_kanji, c.birth_date::text AS birth, s.sln_nm AS salon_name
                    FROM ${S}.customer_master c
                    LEFT JOIN ${S}.sss_sln_mst s ON s.sln_cd = c.salon_code
                    WHERE c.transfer_delete_flag::text = '0' AND c.diana_code = ANY($1::text[])`, [list]),
        pool.query(`SELECT "DIA_CD" AS dia, "SM_GRD" AS sm, "PM_GRD" AS pm, "EXR_DIV" AS er, "DAD_DIV" AS dq, "MEMBER_TYP" AS typ
                    FROM ${S}.license WHERE "DIA_CD" = ANY($1::text[])`, [list]),
        pool.query(`SELECT diana_cd AS dia, gp_club_type FROM ${S}.member_tbl
                    WHERE delete_flag::text = '0' AND diana_cd = ANY($1::text[])`, [list]),
        pool.query(`SELECT "ダイアナコード" AS dia, COUNT(*)::int AS cnt,
                           (array_agg("サロン名" ORDER BY "チェック日" DESC NULLS LAST))[1] AS salon
                    FROM ${S}.body_check WHERE "ダイアナコード" = ANY($1::text[]) GROUP BY 1`, [list]),
        pool.query(`SELECT buyer_diana_cd AS dia, application_number AS app, course_cd, product_code,
                           quantity, unit_price, amount, major_category_name AS major, middle_category_name AS mid
                    FROM l2_tableau.orders_history
                    WHERE buyer_diana_cd = ANY($1::text[]) AND sales_recorded_date BETWEEN $2::date AND $3::date`,
                   [list, params.periodFrom, params.periodTo]),
        // 活動実績：出場者が紹介し、期間内に新しく登録した人の数（紹介）と、そのうち期間内に買った人の数（購入）
        //   紹介者は個人リスト（individual_list_info）から。個人リストに載っていない人は、ボディチェックの紹介者から
        //   （ボディチェックは索引 idx_body_check_diana_date_ref（ダイアナコード・チェック日 DESC・紹介者）だけで引ける形にしている）
        pool.query(`WITH reg AS (
                        SELECT diana_code AS dia FROM ${S}.customer_master
                        WHERE registration_date BETWEEN $2::date AND $3::date),
                    r AS (
                        SELECT reg.dia, COALESCE(NULLIF(TRIM(i.referrer), ''),
                               (SELECT NULLIF(TRIM(b."紹介者"), '') FROM ${S}.body_check b
                                WHERE b."ダイアナコード" = reg.dia AND COALESCE(TRIM(b."紹介者"), '') <> ''
                                ORDER BY b."チェック日" DESC LIMIT 1)) AS ref
                        FROM reg LEFT JOIN ${S}.individual_list_info i ON i.diana_code = reg.dia)
                    SELECT r.ref AS dia, COUNT(*)::int AS ref_cnt,
                           COUNT(*) FILTER (WHERE EXISTS (
                               SELECT 1 FROM l2_tableau.orders_history o
                               WHERE o.buyer_diana_cd = r.dia AND o.sales_recorded_date BETWEEN $2::date AND $3::date))::int AS buy_cnt
                    FROM r WHERE r.ref = ANY($1::text[])
                    GROUP BY r.ref`,
                   [list, params.periodFrom, params.periodTo])
    ]);
    const by = (rows) => { const m = new Map(); rows.forEach(r => m.set(String(r.dia).trim(), r)); return m; };
    return {
        cust: by(cust.rows), lic: by(lic.rows), mem: by(mem.rows), bc: by(bc.rows), refs: by(refs.rows),
        purchases: sumPurchases(orders.rows)
    };
}

// 購入の明細を、出場者ごと・商品ごとの金額（円・税抜）にまとめる
//   ・定期コースやセットの金額は、コース全体の行（商品コードなし）に入っている。
//     同じ注文・同じコースの商品の定価（単価×数量）の比率で、各商品に分ける
//   ・値引き・クーポン（マイナス金額）は商品ごとの金額に含めず、合計にだけ含める
function sumPurchases(lines) {
    const result = new Map();   // dia -> { p: [..14], total }
    const get = dia => {
        if (!result.has(dia)) result.set(dia, { p: PRODUCTS.map(() => 0), total: 0 });
        return result.get(dia);
    };
    const productIndex = (line) => {
        const mj = String(line.major || '').split('-')[0];
        const md = String(line.mid || '').replace(/^[^:]*:/, '');
        const code = String(line.product_code || '').trim();
        if (DISCOUNT_MID.test(md)) return -1;
        return PRODUCTS.findIndex(p => p.test(mj, md, code));
    };
    const byApp = new Map();
    lines.forEach(l => {
        const k = String(l.dia).trim() + '|' + l.app;
        if (!byApp.has(k)) byApp.set(k, []);
        byApp.get(k).push(l);
    });
    byApp.forEach(items => {
        const acc = get(String(items[0].dia).trim());
        items.forEach(l => {
            const amount = Number(l.amount) || 0;
            acc.total += amount;
            if (amount <= 0) return;
            if (!l.product_code && l.course_cd) {
                const parts = items.filter(x => x.product_code && x.course_cd === l.course_cd);
                // 中身の行がないインソールセットは、セットの金額をそのままインソールに入れる
                if (!parts.length && INSOLE_COURSES.has(String(l.course_cd).trim())) {
                    acc.p[PRODUCTS.findIndex(p => p.label === 'インソール')] += amount;
                    return;
                }
                const weights = parts.map(x => Math.max(0, (Number(x.unit_price) || 0) * (Number(x.quantity) || 1)));
                const sum = weights.reduce((a, b) => a + b, 0);
                parts.forEach((x, i) => {
                    const idx = productIndex(x);
                    if (idx < 0) return;
                    acc.p[idx] += sum > 0 ? amount * weights[i] / sum : amount / parts.length;
                });
                return;
            }
            const idx = productIndex(l);
            if (idx >= 0) acc.p[idx] += amount;
        });
    });
    result.forEach(v => { v.p = v.p.map(Math.round); });
    return result;
}

// ---------------------------------------------------- 表の行を組み立てる
async function buildSheet(pool, schema, input, params) {
    const norm = normalizeInput(input);
    if (!isDate(params.contestDate)) norm.errors.push('大会の日付を入力してください。');
    if (!isDate(params.periodFrom) || !isDate(params.periodTo) || params.periodFrom > params.periodTo) {
        norm.errors.push('購入金額の集計期間を正しく入力してください。');
    }
    if (norm.errors.length) return { ok: false, errors: norm.errors, warnings: norm.warnings };

    const db = await fetchMemberData(pool, schema, norm.rows.map(r => r.dia), params);
    const warnings = norm.warnings.slice();
    const rows = norm.rows.map(r => {
        const c = db.cust.get(r.dia), l = db.lic.get(r.dia), m = db.mem.get(r.dia), b = db.bc.get(r.dia), a = db.refs.get(r.dia);
        const buy = db.purchases.get(r.dia) || { p: PRODUCTS.map(() => 0), total: 0 };
        const info = parseEno(normalizeEno(r.eno));   // 「プ40-3」の形のときだけ、年代と年齢を見比べる
        const age = c ? ageAt(c.birth, params.contestDate) : null;
        const row = {
            key: rowKey(r.dia), dia: r.dia, eno: r.eno, line: r.line,
            contest: r.contest, venue: r.venue, division: r.division,
            found: !!c,
            name: c ? ((c.last_name_kanji || '') + ' ' + (c.first_name_kanji || '')).trim() : '',
            age,
            // サロン名：最新のボディチェックの記録から。記録がなければ、会員マスタのサロンコードから
            salon: String((b && b.salon) || (c && c.salon_name) || '').trim(),
            bc: b ? b.cnt : 0,
            sm: l ? gradeText(l.sm) : '',
            pm: l ? gradeText(l.pm) : '',
            er: !!(l && String(l.er).trim() === '001'),
            // チーフ/チャレンジャー：DBのチーフ（会員区分 004）か、Excelのチャレンジャーのどちらかなら○
            chief: !!(l && String(l.typ).trim() === '004'),
            challenger: !!r.challenger,
            dq: !!(l && String(l.dq).trim() === '001'),
            gpc: !!(m && String(m.gp_club_type || '').trim() === '001'),
            ref: a ? a.ref_cnt : 0,   // 活動実績 紹介（人）
            buy: a ? a.buy_cnt : 0,   // 活動実績 購入（人）
            p: buy.p,
            total: buy.total,
            x: r.x,
            warn: []
        };
        if (!c) row.warn.push('会員DBに見つかりません');
        if (info && age != null) {
            const dec = Math.min(70, Math.max(20, Math.floor(age / 10) * 10));
            if (dec !== info.decade) row.warn.push(`ナンバーは${info.decade}代ですが、大会当日の年齢は${age}歳です`);
        }
        if (row.warn.length) warnings.push(`${r.line}行目（${r.eno}）：${row.warn.join('、')}`);
        return row;
    });
    return {
        ok: true,
        columns: norm.columns,
        products: PRODUCTS.map(p => p.label),
        rows,
        warnings
    };
}

// 審査員に渡す形（ダイアナコード・行番号・警告・出場区分を除く）
function toJudgeRows(rows) {
    return (rows || []).map(r => {
        const { dia, line, warn, found, division, ...rest } = r;
        return rest;
    });
}

module.exports = { PRODUCTS, normalizeDia, normalizeEno, parseEno, rowKey, normalizeInput, buildSheet, sumPurchases, toJudgeRows, ageAt, gradeText };
