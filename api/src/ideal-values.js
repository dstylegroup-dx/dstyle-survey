// ====================================================
// 📐 採寸の基準日（基準日までの体型と、基準日時点の年齢の理想値で比べる）
//
// body_check の理想値は採寸ごとの記録ではなく、毎日の取込のときに「いまの年齢」で
// 引き直された値が、その人の全記録に入っている。誕生日を過ぎると1歳上の理想値に
// 変わるため、基準日を過ぎたあとは、基準日時点の年齢で対応表から引き直す。
//
// 対応表 ideal-values.json：{ "性別|年齢|身長": [13項目] }（性別 0=女性 / 1=男性）
//   2026-12-23 に body_check から取り出したもの。
//   元の理想値が改定された場合は取り出し直しが必要（改定に気づけるよう、毎回いまの値と照合する）
// ====================================================
const TABLE = require('./ideal-values.json');

// 対応表の項目の並び（body_check の列名は「理想値_」＋項目名）
const IDEAL_ITEMS = [
    '体重', 'トップバスト', 'アンダーバスト', 'ウエスト', 'ミドルヒップ', 'ヒップ',
    '太もも左', '太もも右', 'ふくらはぎ左', 'ふくらはぎ右', 'アーム左', 'アーム右', '体脂肪率'
];
// 対応表の範囲。範囲外の年齢・身長は端の値、身長の小数は切り捨てで引く（body_check の「理想値KEY」と同じ扱い）
const AGE_RANGE = [20, 80];
const HEIGHT_RANGE = [140, 190];

const clamp = (n, [min, max]) => Math.min(max, Math.max(min, n));

// 日付はすべて 'YYYY-MM-DD' の文字列で扱う（時差でずれないように）
function ageOn(birth, date) {
    const age = Number(date.slice(0, 4)) - Number(birth.slice(0, 4));
    return date.slice(5) < birth.slice(5) ? age - 1 : age;
}

function lookupIdeal(sex, age, height) {
    return TABLE[[sex, clamp(age, AGE_RANGE), clamp(Math.floor(height), HEIGHT_RANGE)].join('|')] || null;
}

function todayJst() {
    return new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// 基準日：起点の日（応募の開始日など）以降、最初に来る3/31
function bodyDateFrom(start) {
    const year = Number(start.slice(0, 4));
    return (start.slice(5) <= '03-31' ? year : year + 1) + '-03-31';
}

// rows    : body_check の全記録（チェック日の古い順）。check_ymd / birth_ymd は 'YYYY-MM-DD'
// bodyDate: 基準日。未設定、または基準日を過ぎていなければ何も変えない
// 戻り値  : { rows, asOf, age, warning }
//   asOf   ：基準日を適用したときだけ入る
//   warning：理想値を基準日時点に直せず、いまの年齢の理想値のままのときに入る
function applyBodyDate(rows, bodyDate, today = todayJst()) {
    if (!bodyDate || today <= bodyDate || rows.length === 0) return { rows, asOf: null, age: null, warning: null };

    const kept = rows.filter(r => r.check_ymd && r.check_ymd <= bodyDate);
    if (kept.length === 0) return { rows: kept, asOf: bodyDate, age: null, warning: null };

    const latest = kept[kept.length - 1];
    const sex = latest['理想値KEY性別'];
    const failed = reason => ({ rows: kept, asOf: bodyDate, age: null, warning: reason });

    // いまの理想値が対応表と違えば、元の理想値が改定されている
    const current = TABLE[[sex, Number(latest['理想値KEY年齢']), Number(latest['理想値KEY身長'])].join('|')];
    if (!current || IDEAL_ITEMS.some((item, i) => toNumber(latest['理想値_' + item]) !== current[i])) return failed('table_mismatch');

    const measured = kept.filter(r => Number(r['チェック時身長']) > 0).pop();
    if (!latest.birth_ymd || !measured) return failed('no_birth_or_height');

    const age = ageOn(latest.birth_ymd, bodyDate);
    const ideal = lookupIdeal(sex, age, Number(measured['チェック時身長']));
    if (!ideal) return failed('not_in_table');

    const fixed = Object.assign({}, latest);
    IDEAL_ITEMS.forEach((item, i) => { fixed['理想値_' + item] = ideal[i]; });
    return { rows: kept.slice(0, -1).concat(fixed), asOf: bodyDate, age, warning: null };
}

function toNumber(v) {
    return v === null || v === undefined || v === '' ? null : Number(v);
}

module.exports = { IDEAL_ITEMS, ageOn, lookupIdeal, bodyDateFrom, applyBodyDate };
