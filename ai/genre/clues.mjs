/**
 * ai/genre/clues.mjs —— 题材 / 世界模式线索的唯一事实源（R4-01 / R4-02 / R4-03 / R5-02）。
 *
 * 为什么单独成模块：
 *   · ai/genre/contract.mjs（G1 题材契约）与 ai/narrative/rhythm.mjs（G4 叙事节奏块）过去各自维护
 *     一份世界模式线索表，先后漂移——「近未来悬疑」「都市异能」在契约块判 realistic/low_fantasy，
 *     在节奏块判 high_fantasy；「妖怪 / 妖魔 / 魔王 / 恶魔」被越界词表当成幻想信号，却没进推断线索，
 *     导致未写 world_mode 的作品被推断为现实，随后被自身题材硬门禁拦下（R4-01）。
 *   · 这里把**越界检测词表 + 普通词语境排除 + 高/低幻想线索**收敛到同一处：
 *     越界检测（genreViolationOf）与「是否幻想线索」的推断（worldModeFromClues）共用同一套判定，
 *     下次补词只改一处，不会再出现「禁词表认它、推断表不认它」的漂移。
 *   · 与 contract.mjs 一样是纯 ESM、零依赖、无副作用（不读库/不读盘/无网络），可被任意层安全 import。
 */

// ── 繁简归一（只覆盖检测词与常见题材线索会用到的字；零依赖手写映射）──────────
const TRAD_TO_SIMP = Object.freeze({
  靈: '灵', 氣: '气', 術: '术', 統: '统', 異: '异', 藥: '药', 獸: '兽', 鬥: '斗',
  機: '机', 賽: '赛', 綁: '绑', 覺: '觉', 嬰: '婴', 體: '体', 劍: '剑', 為: '为',
  懸: '悬', 偵: '侦', 戀: '恋', 愛: '爱', 宮: '宫', 劇: '剧', 娛: '娱', 樂: '乐',
  現: '现', 實: '实', 學: '学', 園: '园', 職: '职', 場: '场', 總: '总', 寵: '宠',
  險: '险', 驚: '惊', 俠: '侠', 門: '门', 飛: '飞', 殺: '杀',
  // NR-01：补全常用繁体字（系統架構師 / 作業系統 / 妖嬈 / 捷運系統 / 說 / 給 …）
  員: '员', 構: '构', 師: '师', 業: '业', 運: '运', 嬈: '娆',
  網: '网', 絡: '络', 電: '电', 腦: '脑', 軟: '软', 盤: '盘', 鍵: '键', 螢: '萤',
  號: '号', 級: '级', 喚: '唤', 鎮: '镇', 戰: '战', 龍: '龙', 鳳: '凤', 陣: '阵',
  寶: '宝', 貝: '贝', 風: '风', 雲: '云', 戲: '戏', 遊: '游', 說: '说', 訴: '诉',
  給: '给', 讓: '让', 將: '将', 對: '对', 與: '与', 個: '个', 們: '们', 這: '这',
  裡: '里', 裏: '里', 開: '开', 啟: '启', 動: '动', 發: '发', 進: '进', 過: '过',
  還: '还', 嗎: '吗', 麼: '么', 樣: '样', 種: '种', 層: '层', 頁: '页', 點: '点',
  線: '线', 練: '练', 煉: '炼', 質: '质', 勢: '势', 眾: '众', 傳: '传', 龜: '龟',
});
const TRAD_CHARS_RE = new RegExp(`[${Object.keys(TRAD_TO_SIMP).join('')}]`, 'g');
/** 把文本里的繁体字归一到简体（只换映射表里的字，其余原样保留）。 */
export function toSimplifiedText(text) {
  return String(text === undefined || text === null ? '' : text).replace(TRAD_CHARS_RE, (ch) => TRAD_TO_SIMP[ch] || ch);
}

/**
 * 现实模式禁止的超自然/系统/修仙等常见词（契约 §4 指定至少覆盖这些）。
 * 词表口径（CR-01，契约 §4 原则的落地）：
 *   · 保留契约点名的全部词（含单字 妖/仙/魔 与 系统），用于提示词与契约 forbidden_terms；
 *   · 另补常见网文同义词（超能力/金手指/灵根/元婴/妖术/仙术/灵兽）；
 *   · 匹配阶段（见 STRONG_TERM_PATTERNS / SAFE_TERM_CONTEXTS）：单字 妖/仙/魔 与通用词 系统
 *     只认高置信的幻想/系统文形态，现实普通词（妖娆/妖魔化/神仙日子/着了魔/系统管理员/司法系统/
 *     重装系统/系统提示/ERP 系统…）默认放行；不是简单删词削弱门禁。
 *   · 词表里不再收录「觉醒者」：现实题材里「时代的觉醒者」是常用表达，而真正的异能觉醒由 异能 命中。
 */
export const SUPERNATURAL_TERMS = Object.freeze([
  '魔法', '法术', '灵力', '修真', '修仙', '系统', '异能', '技能面板',
  '妖', '仙', '魔', '神兽', '灵气', '丹药', '法力', '元力', '斗气',
  '超能力', '金手指', '灵根', '元婴', '妖术', '仙术', '灵兽',
]);
/** 赛博/机甲只在高幻想允许（现实、低幻想都禁用）。 */
export const CYBER_TERMS = Object.freeze(['赛博', '机甲']);

/**
 * 强信号形态（NR-01 / R4-02）：单字 妖/仙/魔 与通用词 系统 在现实题材里大量出现在普通词中
 * （妖娆/妖魔化/神仙日子/着了魔/系统管理员/司法系统/重装系统/系统提示/ERP 系统…）。
 * 「后缀白名单」穷举只能不断补词、仍会误杀（司法/社会/评价/重装/核心…），所以这里改成
 * 只在这些词组成高置信的幻想/系统文形态时才判越界；其余现实普通词默认放行。
 * 词表本身（forbidden_terms / 提示词）不变，仍保留契约 §4 点名的 妖/仙/魔/系统。
 */
// 「X妖」词形（女妖/狐妖/蛇妖/花妖/猫妖/树妖…）：单字 妖 的高置信泛称形态；不含 人妖/作妖 等普通词。
const YAO_FORMS = '[女狐蛇花猫树鱼鸟蝶虫草藤石山水火风雷雪冰鬼猪狗牛马狼虎龙猴兔鼠鸡鸭鹅]妖';
// R6-02：金手指在现实语境里是开放的普通词（水果品种「金手指葡萄」/ 食品 / 硬件 / 影视名 / 游戏修改器 / 比喻），
// 字面命中会把「她买了一串金手指葡萄」误判越界并把 world_mode 翻成 low_fantasy。改为「共现判定」而不是继续补白名单：
// 只有系统文/外挂语境（自带/绑定/拥有/获得… + 金手指、主角的金手指、金手指是系统/面板、金手指出现/觉醒…）
// 才按强信号命中；现实普通搭配没有这些共现，自然放行。
const GOLDEN_FINGER_STRONG = [
  '(?:自带|绑定|绑定了|激活|激活了|觉醒|觉醒了|开启|开启了|触发|拥有|拥有着|获得|获得了|得到|得到了|领取|附带|带着|随身携带|携带)(?:了|着|个|一个|一枚|一份|种)?(?:的)?金手指',
  '(?:主角|男主|女主|猪脚)(?:的)?金手指',
  '金手指(?:是|为|就是|即|叫|名为|叫做)[^。！？；\\n]{0,16}(?:系统|签到|面板|商城|任务|奖励|属性|技能|异能|修为|空间|宝物|道具|能力|外挂|功法|修仙|魔法)',
  '金手指(?:系统|面板|商城|签到|任务|奖励|属性|技能|异能|外挂|空间|开挂|逆天|觉醒|激活|绑定|生效)',
  '金手指(?:出现了?|降临|开启|发动|奖励|来了|帮|帮助|让|带给|带来)',
].join('|');
const STRONG_TERM_PATTERNS = Object.freeze({
  妖: `妖怪|妖精|妖物|妖孽|妖族|妖兽|妖气|妖力|妖术|妖法|妖道|妖王|妖帝|妖皇|妖丹|妖女|妖狐|妖灵|妖邪|妖魅|妖修|妖魔(?!化)|降妖|除妖|捉妖|斩妖|成妖|老妖|${YAO_FORMS}|(?:相信|信奉|崇拜|敬畏|惧怕)[^。！？\\n]{0,12}妖`,
  // N-01：仙女/仙人（比喻、成语、景区/植物名）是现实常用词，不再当成无条件幻想信号；
  // 只保留修仙/仙门/仙界/飞升这类高置信形态。
  // R5-02：仙山/仙岛/仙翁 是常见地名/茶名/风景画题（「他画的仙山」「仙山云雾缭绕的风景照片」），
  // 属于开放的生产性现实语境，逐条补白名单必漏；它们本身不是高置信修炼信号，改由
  // 修仙/仙门/仙界/仙丹/飞升/仙侠 等真正的力量体系词承担越界判定。
  仙: '修仙|修真|仙术|仙法|仙丹|仙药|仙器|仙剑|仙缘|仙途|仙门|仙宗|仙界|仙帝|仙尊|仙灵|仙魄|仙兽|仙果|仙长|仙师|成仙|飞升|仙体|仙骨|仙侠|仙家|仙府|洞天福地',
  魔: '魔法|魔咒|魔物|魔界|魔道|魔修|魔尊|魔皇|魔王|魔族|魔气|魔功|魔剑|魔导师|魔窟|魔域|魔教|妖魔(?!化)|恶魔|魔鬼|(?:相信|信奉|崇拜|敬畏|惧怕)[^。！？\\n]{0,12}魔',
  // N-01：系统提示音/系统空间/系统任务/系统通知/系统警告/系统说 在现实系统文/手机提示里太常见
  // （如「系统通知：流量已用尽」「系统空间不足」「系统说无法访问该文件夹」），不再无条件判越界；
  // 改为高置信形态 + 强共现（绑定系统/系统面板/宿主/脑海里的系统…）。
  // R4-02：去掉裸「给我 / 告诉」——「手机系统给我弹了一条提醒」「系统告诉我文件已损坏」是现实普通句。
  // R5-02 补充：系统文高置信句式——系统发布任务、方括号系统、系统：…宿主、宿主…系统、
  // 「眼前出现了一个系统」（不把 系统通知/系统提示音/系统空间不足/系统警告 等既有安全句重新误杀）。
  系统: '系统(?:面板|宿主|奖励|商城|签到|流|降临|觉醒|进化|绑定|技能|抽奖|打卡|加点|属性)|(?:绑定|绑定了|绑定着|获得|获得了|得到|得到了|拥有|拥有着|激活|激活了|觉醒|开启了?|触发|召唤|自带|随身|神级|无敌|最强|神豪|外挂|签到)(?:了|着|个|一个)?系统|(?:脑海|脑中|脑子里|意识里|耳边|眼前)(?:里|中)?(?:的|出现了?|响起了?|多出(?:了)?|多了(?:个)?)?(?:一个|个)?系统|(?:脑海|脑中|脑子里|意识里|耳边|眼前)[^。！？\\n]{0,24}系统(?:已|已经|刚刚|又)?(?:激活|上线|觉醒|绑定|开启)|系统[^。！？\\n]{0,8}(?:脑海|脑中|脑子里|意识里)|系统(?:已|已经|刚刚|又)?发布(?:了)?(?:新)?任务|【系统】|\\[系统\\]|系统[:：][^。！？\\n]{0,12}宿主|宿主[，,：:\\s]*系统',
  金手指: GOLDEN_FINGER_STRONG,
});

// ── R5-02：幻想名词的「现实普通语境」共享框架 ────────────────────────────────
// 现实题材里 妖怪/恶魔/魔王/金手指 常出现在文化指称（故事/传说/电影）、表演/装扮（戏里扮魔王、
// 恶魔图案的T恤、恶魔角发箍）、商品/食品（金手指饼干、魔王汉堡）与风景/照片（仙山云雾）里。
// 这些语境是开放集合，按例句补白名单只会继续误杀；这里按「语境框架 + 名词指称」统一排除：
//   · 越界检测 findViolationTerms 与真值推断 worldModeFromClues 走同一套判定；
//   · 高置信用法（妖魔横行 / 恶魔在午夜现身 / 他是个妖怪 / 一只妖怪出现了 / 降妖除魔 /
//     主角自带金手指 / 金手指是签到系统 / 绑定系统 / 系统面板）不落在这些框架里，照样命中。
const FICTION_ENTITY = `${YAO_FORMS}|妖怪|妖精|妖魔|妖物|妖女|妖王|老妖|恶魔|魔王|魔鬼`;
// 超自然动作守卫：后接这些动作/状态词时是真实超自然用法，任何语境框架都不得放行。
// R5-02 补充：允许「突然/终于/真的/最终/竟然/果然」等副词插入，并允许「在午夜」「的翅膀」等成分插在动词前
// （「传说中的妖怪真的出现了」「画的恶魔在午夜现身」「电影里的恶魔真的存在」「舞台上的恶魔是真的」）。
const ACTION_ADVERB = '(?:突然|忽然|终于|真的|果然|竟然|居然|最终|最后|已经|正在|立刻|马上|顿时|当场|一下子|猛地|骤然|其实|原来|刚刚|刚才|竟|却|就|还|也|都)';
const ACTION_VERB = '(?:召唤|降临|出现|出没|现身|显形|显灵|跑出来|跑了出来|走出来|走了出来|冲出来|钻出来|爬出来|飞出来|跳出来|冒出来|活过来|活了|活着|复活|苏醒|醒来|睁开眼|睁眼|开口|说话|低语|咆哮|怒吼|哭泣|作祟|害人|害命|吃人|吃|杀|攻击|扑向|扑|抓伤|咬人|咬|缠住|拦住|挡住|跟着|追着|附身|附体|夺舍|施法|施术|发动|吸取|吸食|诅咒|契约|封印|统治|占领|入侵|横行|肆虐|作乱|为祸|来到|走近|走向|袭来|扑来|冲来|成真|应验|存在(?![感在])|是真的(?=$|[。！？；，,!?;\\s])|动了|动了起来|展开|扇动)';
const ACTION_BODY = '(?:翅膀|尾巴|角|耳朵|犄角|獠牙|利爪|触手|身体|身影)';
const ACTION_GUARD = `(?!\\s*(?:在[^，。！？；\\n]{0,6})?(?:${ACTION_ADVERB}){0,3}(?:的?${ACTION_BODY})?\\s*(?:${ACTION_VERB}))`;
// 文化/叙事/周边/食品/地点类名词：实体名词后接它们（可带「的」）时是在指称作品、商品、菜品或地名，不是真实超自然设定。
const ORDINARY_REF_TAIL = '故事|传说|童话|神话|寓言|小说|电影|电视剧|剧集|动画|动漫|漫画|游戏|剧本|戏曲|戏剧|角色|形象|造型|主题|周边|玩偶|手办|公仔|模型|抱枕|挂件|钥匙扣|徽章|冰箱贴|玩具|布偶|面具|画像|照片|海报|明信片|壁纸|雕塑|蛋糕|面包|饼干|曲奇|薯片|辣条|糖果|巧克力|奶茶|咖啡|汉堡|薯条|炸鸡|披萨|蛋挞|雪糕|冰淇淋|零食|铁板烧|烤串|串串|烧烤|烤肉|火锅|麻辣烫|麻辣香锅|冒菜|小吃|小食|菜名|菜品|料理|招牌菜|特色菜|主打菜|甜品|甜点|饮品|果汁|汽水|便当|快餐|套餐|寿司|拉面|炒饭|盖饭|包子|饺子|馄饨|煎饼|手抓饼|关东煮|烤肠|牛排|沙拉|果冻|布丁|月饼|粽子|饭团|蛋卷|鸡翅|鸡腿|牛肉|羊肉|海鲜|小龙虾|餐厅|饭店|酒店|民宿|茶馆|咖啡馆|乐园|主题公园|主题餐厅|公园|景区|景点|旅游|村|镇|街|路';
// 装扮/服饰/道具类名词（含「的」）：恶魔图案的T恤、魔王造型、妖怪面具、恶魔翅膀道具…
// R5-02 补充：翅膀/尾巴/角/耳朵 是身体部位，单独出现（「恶魔的翅膀展开」）是超自然正例，不能无条件放行；
// 只有与装扮/图案/道具名词连用（恶魔角发箍、恶魔翅膀道具）或在穿戴框架里（戴着恶魔翅膀）才排除。
const BODY_PART_TAIL = '角|犄角|耳朵|尾巴|翅膀';
const COSTUME_TAIL = '面具|头箍|发箍|发卡|发夹|头饰|头套|装|妆|装扮|造型|披风|斗篷|服装|衣服|T恤|卫衣|帽子|鞋|袜子|手套|配饰|饰品|装饰|贴纸|印花|纹身|图案|气球|南瓜灯|玩偶|手办|公仔|玩具|布偶|道具';
const ORDINARY_ENTITY_TAIL = `(?:${FICTION_ENTITY})的?(?:(?:${BODY_PART_TAIL})的?)?(?:${ORDINARY_REF_TAIL}|${COSTUME_TAIL})`;
// 穿戴/装扮框架：孩子们戴着恶魔角发箍、戴着恶魔翅膀、穿着恶魔图案T恤…
const WEAR_FRAME = `(?:戴着?|佩戴着?|佩带|披着|穿着|穿了|装扮成?|印着|绣着|别着|贴着)[^，。！？；\\n]{0,4}小?(?:${FICTION_ENTITY})(?:的)?(?:${BODY_PART_TAIL}|${COSTUME_TAIL})${ACTION_GUARD}`;
// 虚构作品/舞台定位：电影里的恶魔、童话中的妖怪、书中的恶魔、画里的妖怪、舞台上的魔王、cosplay 魔王…
const FICTION_FRAME = `(?:戏|剧|电影|电视剧|动画|动漫|漫画|绘本|连环画|小说|故事|童话|传说|神话|游戏|梦|书|画|照片|图片|海报)(?:片|剧|书|作品|院)?(?:里|中|内|上)|舞台(?:上|里)|戏台(?:上|里)|\\b(?:cosplay|cos)\\b`;
// 表演/扮演框架：戏里扮魔王、扮成小恶魔、他演的魔王、cosplay 魔王…
// R5-02 补充：ACTION_GUARD 接入 PERFORM_FRAME（含 FICTION_FRAME 分支），
// 「故事里的妖怪跑出来了」「戏里的魔王真的降临了」「画里的妖怪突然活了」不再被作品/表演框架吞掉。
const PERFORM_FRAME = `(?:扮演|饰演|假扮|装扮成?|化妆成?|扮成|扮作|扮|演)(?:了|着|过|的|成|作)?[^，。！？；\\n]{0,4}小?(?:${FICTION_ENTITY})${ACTION_GUARD}|(?:${FICTION_FRAME})[^，。！？；\\n]{0,12}小?(?:${FICTION_ENTITY})${ACTION_GUARD}`;
// 绘画/雕塑框架：他画的魔鬼很有神韵、他画了一只妖怪、他雕的魔王…；
// 后接超自然动作时不算绘画指称（避免把「他画的恶魔召唤阵」「他画的恶魔突然活了」误放行）。
const ART_FRAME = `(?:画|绘|雕|刻|塑|捏|做)(?:了|着|过|的)(?:一个|一只|一条|一幅|一张|个|只|条|幅|张)?(?:${FICTION_ENTITY})${ACTION_GUARD}`;
// R6-02：小/老/混世 + 魔王/恶魔/妖怪 是常见的昵称、成语或泛称（混世魔王 / 小魔王 / 小恶魔），
// 本身不构成高置信幻想设定——用「共现判定」：只有后接真实超自然动作（ACTION_GUARD 不阻止）时才命中。
// 不再逐条补「混世魔王 / 小魔王」具体称呼，同一规则覆盖 小/老/混世 × 各实体。
const FOLK_NAME_FRAME = `(?:混世小?|小|老)(?:${FICTION_ENTITY})${ACTION_GUARD}`;
// R5-02 补充：作品讨论/关于/讲的是/标题指称框架。
// 书名号《》整体、作品讨论（这本小说讲的是妖怪…）、作文/文章主题（写一篇关于妖怪的作文）、
// 《西游记》里的妖怪 / 《大话西游》里的牛魔王 属于现实普通语境；
// 作品讨论/关于分支恒为指称语境（讲的是妖怪吃人仍是作品讨论），标题分支后接超自然动作时
// 仍由 ACTION_GUARD 拦截（《西游记》里的妖怪跑出来了 仍命中）。
const TITLE_REF = '《[^》\\n]{1,60}》';
const WORK_DISCUSSION_FRAME = `${TITLE_REF}[^。！？\\n]{0,24}小?(?:${FICTION_ENTITY})${ACTION_GUARD}|(?:这本|那本|一部|一本|这篇|那篇|这个|那个|某部|某本|这部|那部)?(?:小说|书|故事|电影|电视剧|动画|动漫|漫画|剧本|作品|剧|作文|文章|课文|论文|报告|帖子|段子|笑话|传说|童话|寓言|游戏)[^，。！？；\\n]{0,6}(?:讲的是|讲的|讲述的是?|讲述|描写的是?|描写|写的是|写的|说的是|说的|关于|有关|围绕)[^，。！？；\\n]{0,8}小?(?:${FICTION_ENTITY})|(?:关于|有关|围绕|讲的是|讲的|讲述的是?|讲述|描写的是?|描写|写的是|写的|说的是|说的)[^，。！？；\\n]{0,8}小?(?:${FICTION_ENTITY})`;
// 作品类型指称：仙侠剧 / 仙侠小说 / 修仙小说 / 魔法小说 / 武侠小说 / 科幻小说 / 赛博朋克电影…
// （看/追/写作品不是作品本身设定）；系统文/重生文/穿越文 等「XX文」本身是题材标签词。
// 同时用于越界检测与 worldModeFromClues 的线索剥离（同一套源），
// 避免「她爱看修仙小说」「她喜欢看系统文」把现实作品推断成高幻想/低幻想。
const GENRE_FICTION_WORDS = '仙侠|修仙|修真|玄幻|奇幻|高武|武侠|灵异|魔法|科幻|星际|太空|末世|废土|赛博朋克|cyberpunk|sci-fi|science fiction';
const GENRE_FICTION_MEDIA = '电视剧|剧|小说|书|作品|故事|动漫|动画|漫画|电影|网剧|短剧|广播剧|有声书|游戏|题材|类型|频道|栏目|分类|板块|圈|迷|粉|同人|番|系列|文';
const GENRE_FICTION_REF = `(?:${GENRE_FICTION_WORDS})(?:${GENRE_FICTION_MEDIA})|(?:系统文|重生文|穿越文|转生文|御兽文)`;
// 魔鬼的常见比喻义：魔鬼身材 / 魔鬼的步伐 / 魔鬼藏在细节里 / 魔鬼教练…
const DEVIL_METAPHOR = `魔鬼(?:般的?|一样的?|似的|式|级)(?:[^，。！？；\\n]{0,6})?|魔鬼的?(?:身材|步伐|步法|舞步|走位|教练|老师|班主任|训练(?:营)?|教程|课程|课表|计划|作息|时间表|日程|食谱|减肥|健身|打卡|考核|考试|面试|销售|话术|谈判|对手|老板|上司|团队|搭档|细节|藏在?细节(?:里|中)?|在细节(?:里|中)|代言人|辞典|词典|手册|操作|手法|布局|穿搭|造型|妆容|微笑|眼神|鱼)`;
// R5-02 补充：品牌/店铺/食品商品名。现实里「这个牌子的恶魔铁板烧很辣」「招牌妖怪小吃」「店里的魔王烤串」
// 是商品/菜品名；只有品牌/店铺标识 + 紧邻的修饰语（的/里/招牌/新品…）或菜品名尾巴才排除，
// 「这家店的老板是妖怪」「店里的恶魔在午夜现身」不在此列（ACTION_GUARD 仍会拦截）。
const BRAND_PREFIX = '(?:这个|那个|某个|一个|一家|这家|那家|某家|某|本)?';
const BRAND_TOKEN = '(?:牌子|品牌|招牌|店铺|店里|小店|超市|便利店|商家|厂家|餐厅|饭店|奶茶店|咖啡店|烧烤店|小吃店|菜单|摊位|小摊|档口|摊|店)';
const BRAND_CONNECTORS = '(?:的|里|中|上|款|种|牌|招牌|系列|旗下|出品|推出|新出|主打|特色|那款|这款|那种|这种|这道|这份|菜单)';
const FOOD_PRODUCT_TAIL = '铁板烧|烤串|串串|烧烤|烤肉|火锅|麻辣烫|麻辣香锅|冒菜|小吃|小食|菜名|菜品|菜|料理|招牌菜|特色菜|主打菜|甜品|甜点|蛋糕|面包|饼干|曲奇|薯片|辣条|糖果|巧克力|奶茶|咖啡|饮料|饮品|汽水|果汁|冰淇淋|雪糕|蛋挞|月饼|粽子|饭团|寿司|拉面|炒饭|盖饭|便当|快餐|套餐|汉堡|薯条|炸鸡|披萨|包子|饺子|馄饨|煎饼|手抓饼|关东煮|烤肠|牛排|沙拉|果冻|布丁|零食|食品|夜宵|早餐|汤|粥|串|茶|酒|肠|翅|腿';
// 商品名：品牌/店铺 + 短修饰 + 幻想词 + （商品/菜品名尾巴），如「这个牌子的恶魔铁板烧」「超市里卖的魔王零食」。
const BRAND_PRODUCT_FRAME = `${BRAND_PREFIX}${BRAND_TOKEN}[^，。！？；\\n]{0,8}小?(?:${FICTION_ENTITY})${ACTION_GUARD}[^，。！？；\\n]{0,4}(?:${FOOD_PRODUCT_TAIL})`;
// 品牌/店铺专名：这个牌子的恶魔很辣、店里的招牌魔王、招牌妖怪…
const BRAND_NAME_FRAME = `${BRAND_PREFIX}${BRAND_TOKEN}(?:${BRAND_CONNECTORS}){0,3}的?小?(?:${FICTION_ENTITY})${ACTION_GUARD}`;
// 菜品/商品命名：这道菜叫恶魔、这个牌子叫魔王、招牌菜名叫妖怪…
const NAMING_FRAME = `(?:招牌菜|特色菜|主打菜|菜名|菜品|菜|小吃|烤串|铁板烧|烧烤|火锅|饮品|甜品|甜点|零食|面包|蛋糕|饼干|品牌|牌子|店名|产品|新品|套餐|招牌)(?:的)?(?:名字|名称|名)?(?:叫|名叫|名为|叫做|取名为?|命名为?)(?:做)?小?(?:${FICTION_ENTITY})${ACTION_GUARD}`;
// 金手指的现实普通义：食品/零食商品名（金手指饼干/曲奇）、店铺招牌、影视作品名（《金手指》）、
// 电脑硬件金手指、游戏作弊/修改器（打游戏用金手指作弊）与既有「这是他的金手指（比喻）」口径；
// 「主角自带金手指」「金手指是签到系统」不匹配。
const GOLDEN_FINGER_SAFE = `(?:是|作为|当作|当成|成为|算是|算作)(?:他|她|我|你|自己)?的?金手指|金手指(?:般|一样|似的)|(?:内存|显卡|主板|电路板|PCB|排线|接口|插槽|连接器|引脚|电子|硬件).{0,8}金手指|金手指.{0,8}(?:氧化|磨损|接触不良|短路|插槽|接口|引脚)|金手指(?:牌|牌子的?|造型的?|形状的?|图案的?)?的?(?:饼干|曲奇|薯片|辣条|糖果|巧克力|奶茶|咖啡|蛋糕|面包|蛋挞|雪糕|冰淇淋|零食|食品|饮料|汽水|汉堡|薯条|炸鸡|鸡翅|鸡腿|饭团|月饼|蛋卷|坚果|果冻|布丁|礼盒|包装)|(?:这家店|那家店|小店|店铺|店里|超市|零食店|百货|商店|招牌|品牌|牌子|厂家).{0,8}金手指|《[^》\\n]{0,60}金手指[^》\\n]{0,60}》|(?:电影|电视剧|小说|书|漫画|动画|游戏|歌曲|节目|店名|品牌|招牌)(?:叫|名叫|名为|叫做|是|取名为?)(?:《)?金手指(?:》)?|(?:打游戏|玩游戏|游戏里|游戏中?|游戏)[^，。！？；\\n]{0,8}金手指|金手指[^，。！？；\\n]{0,6}(?:作弊|开挂|修改器?|外挂|调数值|调属性|刷金币|刷装备|通关)`;

/**
 * 多字词（如 超能力/金手指）与单字 妖/仙/魔 的"现实普通义"语境排除（命中落进这些语境不算越界）。
 * 单字 妖/仙/魔 先由强信号形态收窄，再用这里的共享框架排除文化/表演/装扮/商品语境；
 * 词表本身（forbidden_terms / 提示词）不变，不是删词削弱门禁。
 */
const SAFE_TERM_CONTEXTS = Object.freeze({
  妖: `妖娆|妖艳|妖媚|妖冶|作妖|人妖|妖股|妖风|妖蛾子|妖言惑众|妖魔鬼怪|妖里妖气|妖魔化|小妖精|${FOLK_NAME_FRAME}|${ORDINARY_ENTITY_TAIL}|${WEAR_FRAME}|${PERFORM_FRAME}|${ART_FRAME}|${WORK_DISCUSSION_FRAME}|${BRAND_PRODUCT_FRAME}|${BRAND_NAME_FRAME}|${NAMING_FRAME}`,
  // 仙山/仙岛/仙翁 已移出强信号形态（见 STRONG_TERM_PATTERNS 注释）；保留剩下的现实常用词排除。
  // R5-02 补充：仙侠剧/仙侠小说等作品类型指称（追剧/看小说/写小说）不算作品设定。
  仙: `小仙女|仙女湖|仙女山|仙女座|仙人掌|仙人球|仙人跳|仙贝|仙桃|仙居|仙逝|仙气|仙风道骨|仙鹤|仙草|${GENRE_FICTION_REF}`,
  魔: `魔术|魔都|魔方|魔芋|魔力|魔性|魔幻|魔怔|心魔|入魔|魔爪|魔掌|妖魔鬼怪|魔高一尺|道高一尺魔高一丈|${DEVIL_METAPHOR}|${FOLK_NAME_FRAME}|${ORDINARY_ENTITY_TAIL}|${WEAR_FRAME}|${PERFORM_FRAME}|${ART_FRAME}|${WORK_DISCUSSION_FRAME}|${BRAND_PRODUCT_FRAME}|${BRAND_NAME_FRAME}|${NAMING_FRAME}|${GENRE_FICTION_REF}`,
  超能力: '超能力(?:般|一样|一般|似的|级)',
  金手指: GOLDEN_FINGER_SAFE,
  // 多字词也复用同一套作品类型指称（否则「修仙小说/修真小说/魔法小说」里字面词仍会命中）。
  修仙: GENRE_FICTION_REF,
  修真: GENRE_FICTION_REF,
  魔法: GENRE_FICTION_REF,
  // 赛博/机甲同属作品类型指称（「赛博朋克电影」是现实作品类型，不是现实世界出现赛博义体）。
  赛博: GENRE_FICTION_REF,
  机甲: GENRE_FICTION_REF,
});

// 语境排除 / 强信号正则在模块加载时预编译一次（每次检测不重新拼几百条分支的正则）。
const SAFE_TERM_REGEXES = Object.freeze(Object.fromEntries(
  Object.entries(SAFE_TERM_CONTEXTS).map(([term, source]) => [term, new RegExp(source, 'g')]),
));
const STRONG_TERM_REGEXES = Object.freeze(Object.fromEntries(
  Object.entries(STRONG_TERM_PATTERNS).map(([term, source]) => [term, new RegExp(source, 'g')]),
));
// 所有词共用的安全跨度：书名号《》整体是指称/引用（《魔王》《妖怪手表》《西游记》），
// 里面的幻想词不论属于哪个禁用词都按普通语境处理（R5-02 补充）。
const UNIVERSAL_SAFE_REGEXES = Object.freeze([
  new RegExp(TITLE_REF, 'g'),
]);

function spansOfRegex(re, normalized) {
  re.lastIndex = 0;
  const spans = [];
  let m;
  while ((m = re.exec(normalized)) !== null) {
    if (m[0].length === 0) { re.lastIndex += 1; continue; }
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function safeSpansOf(term, normalized) {
  const re = SAFE_TERM_REGEXES[term];
  return re ? spansOfRegex(re, normalized) : null;
}

function universalSafeSpansOf(normalized) {
  const spans = [];
  for (const re of UNIVERSAL_SAFE_REGEXES) spans.push(...spansOfRegex(re, normalized));
  return spans;
}

/** 某个词在归一后文本里的"越界形态"位置：强信号词按 STRONG_TERM_PATTERNS，其余按字面子串。 */
function termOccurrencesOf(term, normalized) {
  const strong = STRONG_TERM_REGEXES[term];
  if (!strong) {
    const spans = [];
    let from = 0;
    for (;;) {
      const at = normalized.indexOf(term, from);
      if (at < 0) break;
      spans.push([at, at + term.length]);
      from = at + term.length;
    }
    return spans;
  }
  strong.lastIndex = 0;
  const spans = [];
  let m;
  while ((m = strong.exec(normalized)) !== null) {
    if (m[0].length === 0) { strong.lastIndex += 1; continue; }
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

/** 归一后文本里是否出现"未被正常语境排除"的某个词（per-term 语境排除 + 通用书名号跨度）。 */
function hasUnmaskedTerm(normalized, term, universalSafe = []) {
  if (!term) return false;
  const spans = termOccurrencesOf(term, normalized);
  if (!spans.length) return false;
  const safe = safeSpansOf(term, normalized) || [];
  if (!safe.length && !universalSafe.length) return true;
  return spans.some(([s, e]) => !safe.some(([ss, se]) => s >= ss && e <= se)
    && !universalSafe.some(([ss, se]) => s >= ss && e <= se));
}

/**
 * 英文「System」的高信号语境（CR-01 / R5-02）：只认 LitRPG/系统文里把 System 当专名实体的句式：
 *   · 「bound to the System」「activated/awakened/summoned/hosted the System」；
 *   · 被动「summoned/awakened/activated/bound/hosted by the System」；
 *   · 主语「The System said/told/announced/notified/…」。
 * R4-02：必须写成大写的 System（大小写敏感）——小写 `the system told me …` 是普通系统通知，
 * 不是系统文；现实英语文本里 “the system told me the file was corrupted” 不得被误杀。
 * R5-02：System 同时是英语技术文本的高频复合词词头（System administrator / System update /
 * System user account / System clock / System service / System operator / System tray…）。
 * 旧正则只要求绑定/激活类动词出现在 System 前 24 字符内，导致 "He activated the System update."
 * "The administrator was bound to the System clock." 这类普通句被误杀；现在：
 *   · 要求 System 后面不是普通复合名词（只允许句末、标点或从句连接词/谓语延续）；
 *   · 去掉裸 selected 触发（"She selected System from the dropdown." 是界面操作）；
 *   · 绑定/激活/被动句要求人的主语（"The update was selected by the System." 这类技术句不算命中）。
 * R6-02：被动「selected/chosen by the System」与主语「The System selected/chose」在普通英语里也能成立
 * （"He was selected by the System for an interview."），不再单独作为系统文证据；同句若另有
 * bound to the System / The System told 等强信号，由对应句式命中（共现判定）。
 */
const SYSTEM_CLAUSE_TAIL = String.raw`(?=\s*(?:$|[.,;:!?)}]|\s+(?:and|or|but|so|yet|because|when|while|if|then|that|which|who|whom|whose|where|as|to|of|in|on|at|for|with|without|from|by|is|was|were|are|be|been|being|has|have|had|will|would|shall|should|can|could|may|might|must|did|does|do|said|told|asked|spoke|replied|answered|announced|notified|warned|prompted|assigned|rewarded|selected|summoned|gave|offered|showed|displayed|appeared|flashed|chimed|pinged|rejected|accepted|refused|demanded|required|decided|confirmed|unlocked|granted|sent|opened|closed)\b))`;
// 绑定/激活/选中句的「人」主语：普通技术句 "The update/user account/service was selected by the System."
// 这类主语不算命中，避免去掉复合名词后又从被动句误杀回来。
const PERSON_SUBJECT = String.raw`(?:[Hh]e|[Ss]he|[Tt]hey|I|you|[Ww]ho|(?:[Tt]he|[Aa])\s+(?:protagonist|hero|heroine|lead|host|player|narrator|boy|girl|man|woman|student|young man|chosen one)|(?:[Hh]is|[Hh]er|[Tt]heir|[Mm]y|[Yy]our)\s+\w+)`;
const ENGLISH_SYSTEM_PATTERNS = Object.freeze([
  // 绑定类：He was bound to the System and could not refuse. / He bound himself to the System.
  new RegExp(String.raw`\b${PERSON_SUBJECT}\s+(?:was|were|is|are|has been|had been|got|had got|became)\s+(?:bound|tied|linked|connected|contracted)\s+(?:to\s+)?(?:the\s+)?System\b${SYSTEM_CLAUSE_TAIL}`),
  new RegExp(String.raw`\b${PERSON_SUBJECT}\s+(?:bound|binds|binding|tied|linked)\s+(?:(?:himself|herself|themselves|myself|yourself)\s+)?(?:to\s+)?(?:the\s+)?System\b${SYSTEM_CLAUSE_TAIL}`),
  // 激活/觉醒/召唤/寄宿类：System 作为被作用实体，且后面不是 System update/administrator/... 复合名词
  new RegExp(String.raw`\b${PERSON_SUBJECT}\s+(?:activated|awakened|awoke|summoned|hosted)\s+(?:the\s+)?System\b${SYSTEM_CLAUSE_TAIL}`),
  // 被动类：只保留 bound/summoned/awakened/activated/hosted by the System 这类系统文动作；
  // R6-02：chosen/selected by the System 可能是普通英语被动（selected by the System for an interview），已移出。
  new RegExp(String.raw`\b${PERSON_SUBJECT}\s+(?:was|were|is|are|has been|had been|got|had got)\s+(?:summoned|awakened|activated|bound|hosted)\s+by\s+(?:the\s+)?System\b${SYSTEM_CLAUSE_TAIL}`),
  // 系统文里 System 作为说话/发布任务的主语（仅大写 System；The System administrator/update… 不命中）
  // R6-02：selected/chose 可能是普通英语（The System selected him for the interview），已移出。
  /\b[Tt]he\s+System\s+(?:said|told|announced|notified|warned|prompted|assigned|rewarded|summoned|spoke|asked|replied|answered|demanded|required|decided|confirmed|granted|unlocked)\b/,
]);

/**
 * 按禁用词表找出文本里未被正常语境排除的命中词（返回原词表里的词名；英文系统文追加 'System'）。
 * 导出给同模块的 worldModeFromClues 与 contract.mjs 共用——越界判定与推断线索是同一套标准。
 */
export function findViolationTerms(terms, text) {
  const raw = text === undefined || text === null ? '' : String(text);
  const normalized = toSimplifiedText(raw);
  const universalSafe = universalSafeSpansOf(normalized);
  const hits = [];
  for (const term of terms) {
    const normTerm = toSimplifiedText(term);
    if (!normTerm) continue;
    if (hasUnmaskedTerm(normalized, normTerm, universalSafe) && !hits.includes(term)) hits.push(term);
  }
  if (terms.includes('系统') && ENGLISH_SYSTEM_PATTERNS.some((re) => re.test(raw)) && !hits.includes('System')) {
    hits.push('System');
  }
  return hits;
}

// ── 世界模式线索（G1 题材契约 + G4 叙事节奏共用）────────────────────────────
// N-02：科幻/星际/太空/末世/废土/… 同一套线索；裸「未来」只作为**精确题材别名**（genre='未来' → xuanhuan），
// 不放进作品正文推断线索——悬疑/都市作品的背景设定里写「近未来」很常见，不能因此把整本书推断成高幻想并关掉现实硬门禁。
// R4-03：rhythm.mjs 以前另有一份含「未来 / 异能」的 HIGH_FANTASY_RE，与这里漂移；现在两处都调用 worldModeFromClues。
export const HIGH_FANTASY_HINTS = /修仙|修真|玄幻|仙侠|元婴|飞升|宗门|灵根|神兽|妖兽|魔法|法术|法力|灵力|斗气|武魂|灵气|丹药|法宝|秘境|异世界|魔法世界|科幻|星际|太空|末世|废土|赛博朋克|cyberpunk|sci[-\s]?fi|science\s*fiction|futuristic/i;
/** 赛博/机甲等高科技元素按契约只在高幻想允许（realism、low_fantasy 都禁用）。 */
export const CYBER_HINTS = /赛博|机甲|义体|仿生人|神经接口/;
/** 低幻想标记（低魔/武侠/灵异/怪谈…）与明确的穿越/重生网文套路词。 */
export const LOW_FANTASY_RE = /低魔|低幻想|轻奇幻|武侠|江湖|灵异|怪谈|都市传说|low[_ -]?fantasy/i;
// 不把裸「觉醒」当硬线索（"思想觉醒/女性觉醒"是现实题材常用表达）。
// 系统文/转生/御兽是题材标签词（只在推断里算低幻想线索，不进越界词表——现实角色说"在看系统文"不算超自然内容）；
// 与题材归类（contract.resolveGenreKey 的 xuanhuan/仙侠等）同口径，避免「题材文本说玄幻、世界模式说现实」的漂移。
// R6-02：补「穿越文」（带负向前瞻，避免命中「穿越文明/穿越文本」等普通词）；genre='穿越文' 与
// 系统文/重生文/转生文/御兽文 一样按低幻想线索生效（genre key 仍为 general，由世界模式给低幻想定位）。
export const EXTRA_SUPERNATURAL_HINTS = /附身|重生|魂穿|穿书|快穿|系统文|穿越文(?![明化献章件本艺学])|转生|御兽/;

// R5-02 补充：作品类型指称与书名号在推断线索里同样属于普通语境——
// 「她喜欢看仙侠小说」「她爱看修仙小说」「《修仙》」不能把现实作品翻成 high_fantasy；
// 与越界检测的 GENRE_FICTION_REF / TITLE_REF 共用同一套源（不另写一份口径）。
// R6-02：但「genre 字段/整段文本就是题材标签」与「这是一部系统文 / 类型：系统文」是作品自述题材，
// 不能被掩码抹掉（否则系统文/重生文/武侠小说/灵异小说会被推断成 realistic，反向限制题材）。
const TITLE_REF_RE = new RegExp(TITLE_REF, 'g');
const GENRE_REF_RE = new RegExp(GENRE_FICTION_REF, 'g');
const GENRE_WHOLE_LABEL_RE = new RegExp(
  `^(?:${GENRE_FICTION_WORDS})(?:${GENRE_FICTION_MEDIA})$|^(?:系统文|重生文|穿越文|转生文|御兽文)$`,
);
const GENRE_SELF_DECL_SUBJECT = '(?:这|那|本作|本书|这本书|这部作品|这篇作品|作品|题材|类型|分类|标签|风格|定位)';
const GENRE_SELF_DECL_CLASSIFIER = '(?:是|为|属于|算是|算作|归类为|归为)';
const GENRE_SELF_DECL_RE = new RegExp(
  `${GENRE_SELF_DECL_SUBJECT}(?:[^，。！？；\\n]{0,6}?)?${GENRE_SELF_DECL_CLASSIFIER}\\s*(?:一部|一本|一篇|一个|一种|一类|类|部|本|篇|个)?\\s*(?:的)?(?:${GENRE_FICTION_REF})`
  + `|(?:题材|类型|分类|标签|风格|定位)\\s*[：:]\\s*(?:${GENRE_FICTION_REF})`,
  'g',
);

/**
 * 在推断文本里抹掉「作品指称」（书名号、她爱看修仙小说…），但保留作品自述题材：
 *   · 整段文本就是题材标签（genre='系统文'/'武侠小说'/'灵异小说'）时不抹；
 *   · 「这是一部系统文」「本书属于武侠小说」「类型：灵异小说」等自述框架内的指称不抹。
 */
function stripOrdinaryHintMentions(normalized) {
  let out = normalized.replace(TITLE_REF_RE, (m) => ' '.repeat(m.length));
  if (GENRE_WHOLE_LABEL_RE.test(out.trim())) return out;
  const keep = [];
  GENRE_SELF_DECL_RE.lastIndex = 0;
  let m;
  while ((m = GENRE_SELF_DECL_RE.exec(out)) !== null) {
    if (m[0].length === 0) { GENRE_SELF_DECL_RE.lastIndex += 1; continue; }
    keep.push([m.index, m.index + m[0].length]);
  }
  return out.replace(GENRE_REF_RE, (match, offset) => {
    const end = offset + match.length;
    if (keep.some(([s, e]) => offset >= s && end <= e)) return match;
    return ' '.repeat(match.length);
  });
}

/** 在已归一文本上判定世界模式线索；maskOrdinary=false 用于 genre 字段（自述题材，不做指称掩码）。 */
function clueModeOf(normalized, { maskOrdinary = true } = {}) {
  const s = toSimplifiedText(normalized || '');
  if (!s.trim()) return '';
  const clueText = maskOrdinary ? stripOrdinaryHintMentions(s) : s;
  if (HIGH_FANTASY_HINTS.test(clueText) || CYBER_HINTS.test(clueText)) return 'high_fantasy';
  if (LOW_FANTASY_RE.test(clueText)) return 'low_fantasy';
  if (EXTRA_SUPERNATURAL_HINTS.test(clueText)) return 'low_fantasy';
  // 与 genreViolationOf 共用同一套强信号形态 + 普通词语境排除，避免「禁词表认它、推断表不认它」的再次漂移（R4-01）。
  // 这里必须用原始文本 s：findViolationTerms 自带书名号/作品讨论等语境排除；若用已抹掉指称的 clueText，
  // 「《西游记》里的妖怪」会在书名号被抹掉后又被误判成真实越界（R6-02 回归测试抓到）。
  if (findViolationTerms(SUPERNATURAL_TERMS, s).length > 0) return 'low_fantasy';
  return '';
}

/**
 * 由文本 + 题材结论推断世界模式（共享唯一实现）：
 *   1. 题材已定 xuanhuan → 高幻想；
 *   2. genre 字段（genreField）是作品自述题材，不做指称掩码，先按它判线索；
 *   3. 高置信幻想词 / 赛博机甲 → 高幻想；
 *   4. 低幻想标记 / 穿越重生套路 → 低幻想；
 *   5. 与越界检测**同一判定**：文本里出现未被语境排除的超现实禁词（妖怪/妖魔/魔王/恶魔/异能/系统文形态…）→ 低幻想；
 *      普通现实词（妖娆/妖魔化/系统管理员/恶魔蛋糕/妖怪村…）被语境排除，不会把现实作品悄悄翻成幻想。
 * 都没命中返回 ''（由调用方决定默认：契约按现实，节奏块按题材 key）。
 */
export function worldModeFromClues(text, { genreId = '', genreField = '' } = {}) {
  if (genreId === 'xuanhuan') return 'high_fantasy';
  // R6-02：genre 字段是作品自述题材（genre='系统文'/'重生文'/'穿越文'/'武侠小说'/'灵异小说'），
  // 不是「她喜欢看系统文」这种作品指称，不能先被 stripOrdinaryHintMentions 抹掉。
  // R7：但 genreField 只是线索来源之一，不能因它先命中低幻想就短路——标题/简介里的
  // 高幻想/赛博线索仍须能压过题材标签的低幻想线索（高幻想优先合并）。
  const fromText = clueModeOf(text, { maskOrdinary: true });
  const fromGenreField = genreField ? clueModeOf(genreField, { maskOrdinary: false }) : '';
  if (fromText === 'high_fantasy' || fromGenreField === 'high_fantasy') return 'high_fantasy';
  if (fromGenreField) return fromGenreField;
  return fromText;
}
