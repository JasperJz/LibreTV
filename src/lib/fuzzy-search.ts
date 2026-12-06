import type { MatchReason } from './types';

/**
 * 模糊搜索的纯逻辑部分：查询归一化、多变体构造、结果相关性打分。
 *
 * 采集站的 `wd=` 是子串/分词 OR 匹配：短词会返回几百条「沾边」的目录，
 * 拼错、少字、带季名后缀的查询则经常一条都不返回。这里做三件事：
 * 1. 把一次查询展开成几个等价变体（去季名、去括号附注、去空格、繁→简、全角→半角）并发查询；
 * 2. 用同一个打分器对合并后的结果排序并标注命中原因，把沾边的目录压到后面或丢掉；
 * 3. 拼音（vod_en）与英文别名匹配，让「liulangdiqiu」「Inception」也能命中中文片名。
 *
 * 全部是纯函数，浏览器与服务端共用（服务端排序 / 本机片名索引）。
 */

// ---------------------------------------------------------------------------
// 文本归一化
// ---------------------------------------------------------------------------

/** 全角 ASCII（ＡＢＣ！～）与全角空格（U+3000）转半角 */
export function toHalfWidth(s: string): string {
  let out = '';
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x3000) out += ' ';
    else if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
    else out += ch;
  }
  return out;
}

/**
 * 常用繁体字 → 简体字映射（成对书写：繁简）。不是完整的 OpenCC 词表，
 * 只覆盖影视标题里高频的字，目的是让「復仇者聯盟」与「复仇者联盟」归一化后相等。
 * 有歧义的字（乾/著 等）刻意不收，避免把文本改坏。
 */
const TRAD_TO_SIMP_PAIRS =
  '灣湾國国會会電电影影龍龙貓猫戰战愛爱劇剧語语錢钱風风雲云飛飞時时间间門门長长書书車车馬马鳥鸟魚鱼歲岁萬万華华' +
  '總总統统領领導导製制級级樂乐標标准准單单點点數数據据網网線线計计劃划擊击殺杀復复聯联軍军隊队員员歷历藝艺' +
  '術术機机關关鍵键開开無无雙双獨独產产业业質质訴诉匯汇際际區区縣县鄉乡鎮镇島岛遠远邊边運运動动靜静聲声' +
  '畫画夢梦靈灵俠侠義义傳传險险紀纪錄录實实驚惊懸悬勵励溫温戀恋緣缘禮礼親亲鄰邻醫医师師榮荣譽誉獎奖' +
  '項项紅红綠绿藍蓝黃黄銀银鋼钢鐵铁節节黨党幹干部部辦办廳厅處处館馆場场歸归還还過过達达遲迟對对尋寻將将' +
  '專专屬属層层豐丰負负責责貴贵買买賣卖賺赚贈赠趕赶趨趋躍跃軌轨輕轻較较輛辆轉转辭辞辯辩農农這这連连' +
  '週周遊游進进遞递邁迈郵邮鄭郑釋释鈾铀鉛铅銅铜鑰钥鑽钻閉闭閱阅陝陕陸陆陰阴陽阳離离難难霧雾頁页頭头' +
  '題题額额顧顾飯饭餘余驅驱驗验骯脏體体鬥斗魯鲁鮮鲜鳳凤鳴鸣麗丽麥麦麼么齊齐齒齿龜龟臺台裏里於于發发' +
  '兒儿內内兩两嚇吓嚴严喬乔喚唤單单張张強强彈弹彎弯當当徹彻徑径從从恆恒恥耻悅悦憶忆戲戏戶户護护報报' +
  '擋挡據据擇择擾扰攝摄攔拦敗败敘叙斂敛斷断爭争爾尔爺爷犧牺狹狭獅狮獲获獻献現现瑪玛環环瓊琼異异盜盗' +
  '盡尽監监盤盘眾众礙碍祕秘禍祸種种稱称穩稳積积穎颖窮穷竊窃競竞筆笔範范築筑簡简籌筹籃篮籠笼類类糧粮' +
  '約约紋纹納纳紙纸紛纷純纯細细紗纱紹绍經经結结給给絡络絕绝絲丝綁绑維维綱纲緊紧緒绪編编練练緻致縮缩' +
  '績绩織织繞绕繪绘繼继續续罷罢羅罗習习翹翘職职聖圣聞闻聰聪脫脱脈脉腳脚腸肠膚肤膽胆臉脸臘腊臟脏臨临' +
  '興兴舊旧艦舰藥药蘆芦蘇苏蘭兰虛虚蟲虫衛卫衝冲裝装裡里複复襲袭見见覺觉覽览觀观規规視视訂订訓训記记' +
  '討讨讓让許许設设訪访評评詞词試试詩诗誠诚話话該该詳详誤误說说誰谁課课調调談谈請请論论諾诺謀谋謂谓' +
  '講讲謝谢證证識识譯译議议讀读變变讚赞豈岂貝贝財财貸贷費费貼贴貿贸資资賓宾賢贤賣卖購购贏赢軍军輔辅' +
  '輝辉輩辈輪轮輸输逕径遙遥適适選选遺遗隨随隱隐頓顿順顺須须飲饮飾饰養养駕驻鬧闹鍾钟錯错鏡镜閃闪閑闲' +
  '闊阔關关陣阵階阶隕陨難难雖虽' +
  '後后來来個个們们為为傑杰備备傷伤僅仅價价億亿儀仪償偿優优儲储採采隻只臥卧佔占劉刘吳吴帥帅' +
  '慶庆應应揚扬樹树橋桥歐欧殘残氣气澤泽燈灯獄狱盧卢碼码簽签紐纽組组終终罰罚萊莱葉叶蓋盖' +
  '薩萨號号補补觸触贊赞違违陳陈響响頂顶顯显雞鸡鷄鸡產产夢梦瘋疯竇窦縫缝籠笼續续';

const TRAD_TO_SIMP: Map<string, string> = (() => {
  const map = new Map<string, string>();
  const chars = Array.from(TRAD_TO_SIMP_PAIRS);
  for (let i = 0; i + 1 < chars.length; i += 2) map.set(chars[i], chars[i + 1]);
  return map;
})();

/** 繁体 → 简体（仅表内字，见 TRAD_TO_SIMP_PAIRS） */
export function toSimplified(s: string): string {
  let hit = false;
  for (const ch of s) {
    if (TRAD_TO_SIMP.has(ch)) {
      hit = true;
      break;
    }
  }
  if (!hit) return s;
  let out = '';
  for (const ch of s) out += TRAD_TO_SIMP.get(ch) ?? ch;
  return out;
}

/**
 * 片名/关键词归一化：全角→半角、繁→简、小写、去空白与标点符号。
 * 与 cms-parser 的 normalizeTitle 相比多了前两步，其余保持一致，
 * 这样「摔跤吧！爸爸」「摔跤吧!爸爸」「摔跤吧 爸爸」都能归到同一个串。
 */
export function normalizeQueryText(s: string): string {
  return toSimplified(toHalfWidth(s))
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 去掉方括号/圆括号附注：「流浪地球[电影解说]」→「流浪地球」 */
export function stripAnnotations(s: string): string {
  return s.replace(/[[[(（【][^\]）)】]*[\])）】]/gu, '').trim();
}

// ---------------------------------------------------------------------------
// 季名解析
// ---------------------------------------------------------------------------

const CN_DIGITS = '零一二三四五六七八九';

function chineseNumeralToInt(value: string): number | null {
  const digits = Number(value);
  if (Number.isFinite(digits)) return digits;
  const chinese = value.replace('兩', '二').replace('两', '二');
  if (/^[一二三四五六七八九]$/u.test(chinese)) return CN_DIGITS.indexOf(chinese);
  if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(chinese)) {
    const [tens, units] = chinese.split('十');
    return (tens ? CN_DIGITS.indexOf(tens) : 1) * 10 + (units ? CN_DIGITS.indexOf(units) : 0);
  }
  return null;
}

export interface SeasonSuffix {
  /** 去掉季名后的基础片名（归一化串） */
  base: string;
  season: number;
  /** 「第X季」「Season N」这类明确写法；片名末尾的裸数字（流浪地球2）不算 */
  explicit: boolean;
}

/** 「第X季/第X部/第X篇」；输入是归一化串（无空白），季名后可直接跟附注文字（第二季粤语） */
const CN_SEASON_RE = /^(.*?)第\s*([1-9]\d?|[一二兩两三四五六七八九十]{1,3})\s*[季部篇]/u;
/** 末尾裸数字：基础片名必须以非数字结尾，避免「2012」被拆成「20」+「12」 */
const BARE_DIGITS_RE = /^(.*[^\d])([1-9]\d?)$/u;
/** 英文季名：用于原始串（保留空白），「Season 2」「S2」必须在末尾；捕获 1=基础片名 2=季号 */
const EN_SEASON_RE = /^(.*?)[sS](?:eason)?\s*([1-9]\d?)\s*$/u;

function toSeason(base: string, season: number | null, explicit: boolean): SeasonSuffix | undefined {
  const normalizedBase = normalizeQueryText(base);
  if (!normalizedBase || season === null || season <= 0) return undefined;
  return { base: normalizedBase, season, explicit };
}

/** 从归一化片名里拆中文季名或末尾裸数字 */
export function splitSeasonSuffix(normalizedName: string): SeasonSuffix | undefined {
  const t = normalizedName.trim();
  if (!t) return undefined;
  const cn = t.match(CN_SEASON_RE);
  if (cn) {
    const result = toSeason(cn[1], chineseNumeralToInt(cn[2]), true);
    if (result) return result;
  }
  const bare = t.match(BARE_DIGITS_RE);
  if (bare) return toSeason(bare[1], Number(bare[2]), false);
  return undefined;
}

/** 从原始串（可含空白、大小写）里拆「Season N」「S2」 */
export function splitEnglishSeason(raw: string): SeasonSuffix | undefined {
  const t = toHalfWidth(raw).toLowerCase().trim();
  const match = t.match(EN_SEASON_RE);
  if (!match) return undefined;
  return toSeason(match[1], Number(match[2]), true);
}

// ---------------------------------------------------------------------------
// 查询分析
// ---------------------------------------------------------------------------

export const MAX_QUERY_VARIANTS = 3;

export interface QueryInfo {
  /** 用户输入（trim 后） */
  raw: string;
  /** 完整归一化串 */
  normalized: string;
  /** 去掉季名后缀后的归一化串（无季名时等于 normalized） */
  base: string;
  season: number | null;
  explicit: boolean;
  /** 归一化后只剩 ASCII 字母数字（拼音或英文） */
  latin: boolean;
  /** 按空白/标点切出的归一化词 */
  tokens: string[];
  /** 要并发发给采集站的查询变体，去重后首项即原始输入，最多 MAX_QUERY_VARIANTS 个 */
  variants: string[];
}

export function analyzeQuery(wd: string): QueryInfo {
  const raw = wd.trim().slice(0, 100);
  const normalized = normalizeQueryText(raw);
  const season = splitEnglishSeason(raw) ?? splitSeasonSuffix(normalized);
  const base = season?.base ?? normalized;
  const tokens = raw
    .split(/[\s\p{P}\p{S}]+/u)
    .map(normalizeQueryText)
    .filter(Boolean);
  const latin = /^[a-z0-9]+$/u.test(normalized);

  const variants: string[] = [];
  const seen = new Set<string>();
  const push = (v: string) => {
    const key = v.trim().toLowerCase();
    if (!key || seen.has(key) || variants.length >= MAX_QUERY_VARIANTS) return;
    seen.add(key);
    variants.push(v.trim());
  };
  push(raw);
  // 归一化串：去空格/标点、繁→简、全角→半角后的写法（「liu lang」→「liulang」能命中 vod_en）
  if (normalized !== raw.toLowerCase()) push(normalized);
  // 去掉括号附注（「流浪地球[电影解说]」→「流浪地球」）
  push(normalizeQueryText(stripAnnotations(raw)));
  // 去季名：源站对「流浪地球第二季」几乎是零结果，用基础片名查再按季名排序
  if (season) push(base);

  return {
    raw,
    normalized,
    base,
    season: season?.season ?? null,
    explicit: season?.explicit ?? false,
    latin,
    tokens,
    variants,
  };
}

// ---------------------------------------------------------------------------
// 相关性打分
// ---------------------------------------------------------------------------

export interface Relevance {
  score: number;
  reason: MatchReason;
}

/** 命中原因的展示文案 */
export const MATCH_REASON_LABEL: Record<MatchReason, string> = {
  exact: '精确',
  season: '季名匹配',
  base: '同系列',
  prefix: '开头匹配',
  contains: '包含',
  alias: '英文片名',
  pinyin: '拼音',
  tokens: '关键词',
  fuzzy: '模糊',
  similar: '相近',
};

const SIMILARITY_FLOOR = 0.6;

/** 编辑距离（Levenshtein）；任一侧超过 maxLen 返回 null（长串算这个不划算） */
export function levenshtein(a: string, b: string, maxLen = 48): number | null {
  if (a.length > maxLen || b.length > maxLen) return null;
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

export function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const dist = levenshtein(a, b);
  if (dist === null) return 0;
  return 1 - dist / Math.max(a.length, b.length);
}

function isSubsequence(needle: string, hay: string): boolean {
  if (!needle) return false;
  const need = Array.from(needle);
  let i = 0;
  for (const ch of hay) {
    if (ch === need[i]) {
      i += 1;
      if (i >= need.length) return true;
    }
  }
  return false;
}

/** 英文别名/拼音匹配用的 vod_en 归一化：小写并去掉非字母数字 */
function normalizeLatin(s: string | undefined): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * 在 vod_en（拼音 + 英文 + 附注拼成的一串）里找与查询拼写相近的片段：
 * 按查询长度 ±2 开滑动窗口算相似度，长词允许 2 处错、短词只允许 1 处。
 * 「insepsion」→「…Inception…」靠这里命中。
 */
function fuzzyLatinMatch(query: string, en: string): boolean {
  if (query.length < 5 || !en) return false;
  const minLen = Math.max(4, query.length - 2);
  const maxLen = query.length + 2;
  for (let len = minLen; len <= maxLen; len++) {
    if (len > en.length) break;
    const threshold = len >= 8 ? 0.75 : 0.8;
    for (let start = 0; start + len <= en.length; start++) {
      if (similarity(query, en.slice(start, start + len)) >= threshold) return true;
    }
  }
  return false;
}

/**
 * 单条结果与查询的相关度：分数越高越靠前，返回 null 表示无关（应丢弃）。
 * 规则按优先级排列，命中即返回。
 */
export function scoreRelevance(name: string, info: QueryInfo, enName?: string): Relevance | null {
  const nn = normalizeQueryText(name);
  if (!nn || !info.normalized) return null;
  if (nn === info.normalized) return { score: 100, reason: 'exact' };

  const plain = toHalfWidth(stripAnnotations(name)).toLowerCase();
  const core = normalizeQueryText(plain);
  const nameSeason = splitEnglishSeason(plain) ?? splitSeasonSuffix(core);
  const nameBase = nameSeason?.base ?? core;

  if (info.season !== null) {
    if (nameSeason && nameSeason.season === info.season) {
      if (nameBase === info.base) return { score: 95, reason: 'season' };
      if (nameBase.includes(info.base) || info.base.includes(nameBase)) {
        return { score: 85, reason: 'season' };
      }
    }
    // 同系列其他季：排在本季之后，但仍比沾边结果靠前
    if (nameBase === info.base) return { score: nameSeason ? 55 : 70, reason: 'base' };
  } else if (nameSeason && nameBase === info.base) {
    return { score: 88, reason: 'base' };
  }

  if (info.latin) {
    if (name.toLowerCase().includes(info.raw.toLowerCase())) return { score: 75, reason: 'alias' };
    const en = normalizeLatin(enName);
    if (en && en.includes(info.normalized)) return { score: 60, reason: 'pinyin' };
    if (en && fuzzyLatinMatch(info.normalized, en)) return { score: 45, reason: 'similar' };
  }

  // 前缀/包含：完整查询与去季名的基础片名各试一次，取最高
  let best: Relevance | null = null;
  for (const probe of info.base === info.normalized ? [info.normalized] : [info.normalized, info.base]) {
    if (nn.startsWith(probe) || core.startsWith(probe)) {
      if (!best || best.score < 80) best = { score: 80, reason: 'prefix' };
    } else if (nn.includes(probe)) {
      if (!best || best.score < 70) best = { score: 70, reason: 'contains' };
    }
  }
  if (best) return best;

  if (info.tokens.length > 1 && info.tokens.every((token) => nn.includes(token))) {
    return { score: 55, reason: 'tokens' };
  }

  // 子序列：查询的字按顺序出现在片名里（「流浪球」→「流浪地球」），首字对上加分
  const probe = info.base;
  if (probe.length >= 2 && isSubsequence(probe, core)) {
    return { score: core.startsWith(probe[0]) ? 50 : 40, reason: 'fuzzy' };
  }

  // 拼写相近：中文错字、英文拼错（主要靠本机索引命中）
  if (probe.length >= 3) {
    const sim = similarity(probe, nameBase);
    if (sim >= SIMILARITY_FLOOR) return { score: 30, reason: 'similar' };
  }
  return null;
}

/**
 * 过滤无关结果并按相关度排序（稳定排序：同分保持采集站自身顺序）。
 * 附上 matchReason 供卡片标注。
 */
export function rankResults<T extends { name?: string; enName?: string }>(
  items: T[],
  wd: string
): (T & { matchReason?: MatchReason })[] {
  const info = analyzeQuery(wd);
  if (!info.normalized) return items;
  const scored: { item: T & { matchReason?: MatchReason }; score: number }[] = [];
  for (const item of items) {
    const rel = scoreRelevance(item.name ?? '', info, item.enName);
    if (!rel) continue;
    scored.push({ item: { ...item, matchReason: rel.reason }, score: rel.score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.item);
}
