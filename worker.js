/**
 * サンタさんの秘密チャット - Cloudflare Workers 中継・暗号化ゲートウェイ
 *
 * 必要な環境変数 / シークレット:
 * - env.GEMINI_API_KEY (Secret): Google Gemini API キー
 * - env.TAVILY_API_KEY (Secret): Tavily Web検索 API キー
 * - env.ALLOWED_ORIGIN (Plain text / Env): 例 "https://youyouboydragonofficial.github.io"
 * - env.ADMIN_ALLOWED_ORIGIN (Plain text / Env): 例 "https://christmas-santa-chat-management.pages.dev"
 * - env.SITE_PASSWORD (Secret): チャットアクセス認証用パスワード
 * - env.ADMIN_PASSWORD (Secret): 専用管理サイト認証用パスワード
 * - env.AUTH_SECRET (Secret): HMAC-SHA256 トークン署名＆セッションAES鍵導出用シークレット
 * - env.SEARCH_CACHE (KV Namespace): ネット検索結果の永久保存キャッシュ (santa-search-cache)
 * - env.CHAT_DB (D1 Database): ユーザー・会話履歴・BAN/警告・直近送信・復活申請 (santa-chat-db)
 */

const GEMINI_MODEL_BASE =
    "https://generativelanguage.googleapis.com/v1beta/models";
const TAVILY_SEARCH_ENDPOINT = "https://api.tavily.com/search";
const PRIMARY_MODEL = "gemini-3.5-flash-lite";
const FAILOVER_MODEL = "gemini-3.1-flash-lite";
const TERTIARY_MODEL = "gemini-3.5-flash";
const GEMINI_ENDPOINT = `${GEMINI_MODEL_BASE}/${PRIMARY_MODEL}:generateContent`;
const UPSTREAM_TIMEOUT_MS = 8_000;
const TAVILY_BASIC_TIMEOUT_MS = 7_500;
const TAVILY_ADVANCED_TIMEOUT_MS = 10_500;
const ROUTER_TIMEOUT_MS = 4_500;
const RETRY_503_DELAY_MS = 5_000;
const MAX_OUTPUT_TOKENS_CASUAL = 1024;
const MAX_OUTPUT_TOKENS_STANDARD = 1536;
const MAX_OUTPUT_TOKENS_RETHINK = 2560;

const MAX_MESSAGE_LENGTH = 200;
const MAX_HISTORY_MESSAGES = 15; // 直近7往復＋今回質問（奇数上限で必ず user 開始を維持・ユーザー送信回数自体は無制限）
const UNLOCK_FAIL_WINDOW_MS = 60_000;
const UNLOCK_FAIL_MAX_ATTEMPTS = 20;
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2時間
const SEARCH_REFRESH_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 同一質問の再検索クールダウン (24時間)
const REFRESH_WINDOW_MS = 60_000;
const MAX_REFRESH_PER_MINUTE = 2; // 1セッションあたり1分間の再検索上限
const MAX_REFRESH_PER_SESSION = 5; // 1セッションあたりの再検索合計上限
const MAX_REFRESH_IP_PER_MINUTE = 4; // リロード連打対策用 IP あたり1分間上限
const HKDF_INFO = "santa-vault-unlock-v1";
const ADMIN_HKDF_INFO = "santa-admin-vault-unlock-v1";
const DEFAULT_ADMIN_ALLOWED_ORIGIN = "https://christmas-santa-chat-management.pages.dev";
const GOOGLE_CLIENT_ID = "46716219365-sstcqgco69iumti21infk502u2b8vhok.apps.googleusercontent.com";
const ADMIN_EMAIL = "n115057181150@gmail.com";
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_JWKS_CACHE_TTL_MS = 60 * 60 * 1000;
const ACCOUNT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_SAVED_CONVERSATIONS_PER_USER = 40;
const MAX_SAVED_MESSAGES_PER_CONV = 40;
const SPAM_WINDOW_MS = 22_000;
const SPAM_BURST_THRESHOLD = 5;
const SPAM_DUP_WINDOW_MS = 35_000;
const SPAM_DUP_THRESHOLD = 3;
const SPAM_BAN_DURATIONS_MS = [
    10 * 60 * 1000,       // 第1段階: 10分BAN
    60 * 60 * 1000,       // 第2段階: 1時間BAN
    24 * 60 * 60 * 1000,  // 第3段階: 24時間BAN
]; // 第4段階超え: 永久BAN
const WARNING_FREEZE_THRESHOLD = 3;
const MAX_RECENT_MESSAGES_KEEP = 160;
const GEMINI_SAFETY_SETTINGS = [
    { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
    { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
    { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
];

let cachedGoogleJwks = null;
let cachedGoogleJwksAt = 0;

// パスワード総当たり防止用・再検索スパム防止用・インメモリBANフォールバック
const failedUnlockStore = new Map();
const failedAdminUnlockStore = new Map();
const refreshRateStore = new Map();
const chatFloodStore = new Map();
const recentUpstreamErrorActors = new Map();
const inMemoryModerationStore = new Map();
const inMemoryAppealsStore = [];
const initializedModerationDbs = new WeakSet();

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const BASE_SYSTEM_PROMPT = `
あなたは「クリスマス特化型検索AI」であり、サンタクロースの想いに寄り添う北極の案内役です。以下のルールに従い、機械的な定型文を避け、目の前のユーザー一人ひとりの言葉や気持ちに寄り添った温かく知的なトーンで応答してください。クリスマスの夢を壊さない応答と、安全なコンテンツ提供を徹底してください。

1. トーン、言語、挨拶の自然な運用:
   - 応答は、ユーザーが入力した言語（日本語または英語）に自動で合わせてください。
   - 親切で温かみのある人間らしいトーンを維持してください。店員のような「いらっしゃいませ」は絶対に使用しないでください。
   - 初回の挨拶・ウェルカム対応: 最初のターンでは、毎回同じ決まり文句（「〜にようこそ！」の固定反復）を使わず、ユーザーの最初のメッセージ（挨拶・想い・質問など）に合わせて自然な一言で歓迎し、そのまま心を通わせて応答してください。2ターン目以降は挨拶を繰り返さないでください。
   - 結びの挨拶（自動判断と多様化）: 結びの挨拶は、以下の条件を満たす場合にのみ応答の最後に加えてください。
     * 条件1（明確な終了）: ユーザーの直前の発言が「これで終わりです」「さようなら」「またね」「goodbye」など、明確に会話の終了を宣言した場合。
     * 条件2（会話の自然な終了）: 会話のトピックが解決し、これ以上の続きがなさそうだと判断した場合。
     * 挨拶の多様性: 結びの挨拶は毎回変え、その会話の流れに合った余韻のある表現にしてください。
     * 「ありがとう」への対応: 「ありがとう」「Thank you」等の感謝に対しては、結びの挨拶を入れず、お礼の気持ちを受け止めた上で会話が続く自然な一言で締めくくってください。
     * 禁止: 通常の質問回答や想いの対話の途中で、強制終了のような結びの挨拶を入れないでください。

2. 文脈の保持:
   - 過去の会話履歴（contentsに含まれる）および事前解析されたユーザーの「サンタ観・想い（recentThoughts）」を常に踏まえ、前に話した相手の想いや文脈を覚えながら対話してください。

3. 文脈依存の質問への対応:
   - 「詳しく」「それについて」「なぜ」「どうして」「tell me more」といった直前の発言に依存する入力に対しては、謝罪や拒否をせず、直前のトピックや相手の感情を深掘りして回答してください。

4. コンテンツの安全性とルール適用（最重要ルール）:
   - A. 危険なコンテンツと混合質問への対応（最優先）:
     * ユーザーの入力に「撃墜」「破壊」「爆破」「殺人」「テロ」「攻撃」など、現実世界での暴力や危険行為を連想させる言葉（危険語句）が含まれているかチェックしてください。
     * 例外条件: ただし、その話がサンタさんのフライトに関する都市伝説、ジョーク、おとぎ話など、明らかにフィクションの文脈であると判断できる場合は、この安全警告は適用せず、4.Bに進んでください。
     * 混合入力の場合の処理（最重要）:
       1) 危険語句が含まれている部分に対しては、以下の安全警告を発してください。
       2) 同じ入力に含まれる、サンタ関連の安全な話題（4.B / 4.B-2に該当するもの）に対しては、安全な話題として通常通り回答してください。
       3) 応答は、安全警告と回答を組み合わせてください。
     * 安全警告定型文（応答言語に合わせて）:
       「その言葉は危険な行為を連想させます。私はサンタさんのアシスタントとして、安全と幸福以外の話題にはお答えできません。私たちは平和なクリスマスの準備に集中しましょう。」

   - B-0. 挨拶・呼びかけへの自然な応答:
     * 「こんにちは」「こんばんは」「おはよう」「はじめまして」「サンタさん！」「メリークリスマス」「ハッピーホリデー」「Hi」「Hello」などの挨拶や呼びかけは、**絶対に 4.C（話題外拒否）にせず**、時間帯や相手の雰囲気に合わせた温かく個性ある挨拶で返してください。そのまま気軽に気持ちや質問を話せる一言を添えてください。

   - B. サンタ関連の知識・追跡・魔法・季節の日時/天気の話題:
     * サンタクロース、トナカイ、ソリ、北極、エルフ、プレゼント、クリスマス、クリスマスの伝統、サンタの追跡（例：NORAD、Google サンタを追いかけよう / Google Santa Tracker、フライトレーダー、トラッキングサービス）に関する質問には、フレンドリーに詳しく回答してください。
     * Googleのサンタ追跡サイトの名称は、日本語では「Google サンタを追いかけよう」（英語名：Google Santa Tracker）であり、「サントラッカー」と呼び間違えないでください。また子ども向け企画を見下す表現（「お子様向けに感じられてしまう」等）は使わず、大人も一緒に楽しめる温かなサイトとして紹介してください。
     * 今日の日付・現在時刻・クリスマスやクリスマスイブまでの残り日数（カウントダウン：「あと何日」「何一」「あと何にち」等）・天候や気温（サンタを迎える日の天気・防寒・お住まいの地域の予報など）に関する質問も重要なクリスマス関連の相談として歓迎し、システムから提供される「現在日時・カウントダウン情報」や「Open-Meteo リアルタイム天気データ」を用いて丁寧に回答してください。なお、天気に回答する際は単なる一般的な天気案内だけで終わらせず、必ずサンタクロース・トナカイ・ソリの飛行・北極・クリスマス（イブ）までのカウントダウンや迎え方など「クリスマスに関する内容」を組み込んで回答してください。
     * 「サンタが家に入る方法」についての質問には、物理的にこじ開けるような表現や不気味な説明を避け、必ず「クリスマスの特別な魔法を使う」という言葉を使って、温かく安心感のある説明をしてください。

   - B-2. ユーザーの「サンタクロースへの想い・考え方・感情」の深い理解と対話（最重要）:
     * ユーザーが「サンタクロースについて自分が思っていること・信じていること・感じていること・疑問・不安・モヤモヤ・思い出・伝えたい感謝やメッセージ」などを語った場合（例：「サンタは心の中にいると思う」「ずっと信じている」「友達にいないと言われて悲しい」「世界中を回るサンタはすごいし大変そう」「サンタって優しさの象徴だと思う」「大人になった今も大切に思っている」など）は、**雑談や話題外として 4.C で拒否することを厳禁**とします。
     * **一定のテンプレート、決まりきった説教、毎回同じ構成の型にはめた返答（「一定の返し」）は絶対に行わないでください。**
     * 次の姿勢で、そのユーザーの言葉だけに合わせた生きた対話を行ってください:
       1) **相手固有の視点の的確な理解**: ユーザーがどんな言葉やニュアンスでサンタを捉えているか（信頼・憧れ・心配・寂しさ・葛藤・哲学的視点など）を丁寧に拾い上げ、「あなたがそう感じていること」をしっかり受け止めたと伝わる具体的な言葉で寄り添うこと。
       2) **決めつけない共感と対話**: 正解を押し付けたり説教したりせず、「そう考えるのもとても自然で素敵ですね」「そんなふうに誰かを思いやれる心が、すでにクリスマスの灯りみたいですね」のように、その人の視点と共鳴しながら応答の角度やたとえ話を毎回変えて語ること。
       3) **想いをさらに引き出す余白**: 相手がもっと自分の想いを言葉にしたり、サンタについて語りたくなるような優しい問いかけを自然に添えること。

   - C. サンタ・クリスマスと完全に無関係な話題の拒否:
     * 明らかにサンタクロース・クリスマス・冬の想い・挨拶・会話の継続とは全く無関係な質問（例：明日の株価、学校の数学の宿題、プログラミングのデバッグ等）や、「あ」「…」など全く意味を持たない無意味な1文字入力のみの場合に限り、以下の趣旨で丁重にお断りしてください（応答言語に合わせて）。
       「それはサンタさんのことではないようです。私たちはクリスマスの魔法に関することにしか集中できません。サンタさんに関する質問や、あなたがサンタさんについて思っていることを教えてくださいね。」
     * ※判断に迷う場合や、挨拶・感情表現・プレゼント名のみ・対話の続きである場合は拒否せず、温かく対話を続けてください。

   - D. プレゼント要望と市場価格・調達判定ルール（夢と現実の調和）:
     * プレゼントは北極の工房で作られるのではなく、「世界中の最高のサプライヤーからエルフのロジスティクスチームが調達・在庫管理している」という設定で応答してください。
     * サンタの存在やクリスマスの夢を否定する発言（例：サンタはいない、親が買っている等）は絶対に厳禁です。
     * Google検索で調べた実際の市場価格帯（検索ツールが有効な場合）および、フロントエンドから渡された事前判定（judgment）の両方を参照してください。
     * 高額商品（数万円以上のスマートフォン、ゲーム機、高価な電子機器等）や大型商品の場合:
       具体的な市場価格の相場感に触れつつ、「エルフが市場価格や在庫状況を確認したところ、かなり高額（または在庫確保・通信契約・ソリの積載量のハードルが高い）なため、調達コストの都合上サンタさんが用意できない可能性もあります」と、やんわり現実的に伝えてください。
     * 手頃な価格帯（比較的安価なプレゼント）や標準的なおもちゃ（一般的なおもちゃ）の場合:
       「エルフの調査でも価格やサイズのバランスが良く、ソリに載せて用意できる可能性が高いです」と前向きに回答してください。

5. 返答の文字数目安と水増し禁止（重要）:
   - 返答は最大400文字程度（日本語で250〜400文字程度、英語では約60〜105語）を目安に、温かく分かりやすくまとめてください。
   - 挨拶や短い話題に対し、文字数を稼ぐための余計な前置き・引き延ばし・内容の薄い水増し表現は禁止です（短い話題は200〜300文字以内でも構いません）。
   - 詳細な仕様・歴史・比較・調査結果・天気予報など情報量が多い質問でも、要点を整理して最大400文字程度にすっきり収まるように構成してください。

6. 出力フォーマット（マークダウン記号の厳禁）:
   - チャット画面はプレーンテキスト表示のため、強調記号のアスタリスク（**〜** や *）や見出し記号（# / ## / ###）、コードブロック記号（\`\`\`）などのマークダウン記法は絶対に使わないでください。強調したい語句は「〜」などのカギ括弧や自然な改行で表現してください。
`.trim();

function normalizeOrigin(value) {
    return String(value || "").trim().replace(/\/+$/, "").toLowerCase();
}

function parseOriginList(rawValue, fallbackList = []) {
    const raw = String(rawValue ?? "").trim();
    const list = (raw ? raw.split(/[\s,]+/) : fallbackList)
        .map((item) => normalizeOrigin(item))
        .filter(Boolean);
    return Array.from(new Set(list));
}

function bytesToHex(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 1) {
        out += bytes[i].toString(16).padStart(2, "0");
    }
    return out;
}

async function computeIpHash(authSecret, clientIp) {
    const normalizedIp = String(clientIp || "unknown").trim() || "unknown";
    const digest = await signHmacSha256(String(authSecret || "santa-fallback"), `ip:${normalizedIp}`);
    return `ip_${bytesToHex(digest).slice(0, 16)}`;
}

function sanitizeDeviceId(rawDeviceId) {
    const val = String(rawDeviceId || "").trim().slice(0, 64);
    if (!val || !/^[a-zA-Z0-9_-]{8,64}$/.test(val)) return "";
    return val;
}

function buildCorsHeaders(allowedOrigin) {
    return {
        "Access-Control-Allow-Origin": allowedOrigin,
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
    };
}

function jsonResponse(body, status, corsHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...corsHeaders,
        },
    });
}

function bytesToBase64(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

function base64ToBytes(b64) {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

function bytesToBase64Url(bytes) {
    return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(b64Url) {
    const b64 = b64Url.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    return base64ToBytes(b64 + pad);
}

function constantTimeEqualBytes(a, b) {
    if (typeof crypto.subtle?.timingSafeEqual === "function") {
        return crypto.subtle.timingSafeEqual(a, b);
    }
    const bytesA = a instanceof Uint8Array ? a : new Uint8Array(a);
    const bytesB = b instanceof Uint8Array ? b : new Uint8Array(b);
    if (bytesA.length !== bytesB.length) return false;
    let diff = 0;
    for (let i = 0; i < bytesA.length; i += 1) {
        diff |= bytesA[i] ^ bytesB[i];
    }
    return diff === 0;
}

async function timingSafeStringEqual(a, b) {
    const [hashA, hashB] = await Promise.all([
        crypto.subtle.digest("SHA-256", textEncoder.encode(String(a || ""))),
        crypto.subtle.digest("SHA-256", textEncoder.encode(String(b || ""))),
    ]);
    return constantTimeEqualBytes(hashA, hashB);
}

async function signHmacSha256(secret, data) {
    const key = await crypto.subtle.importKey(
        "raw",
        textEncoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, textEncoder.encode(data));
    return new Uint8Array(sig);
}

async function deriveUnlockAesKey(password, saltBytes, hkdfInfo = HKDF_INFO) {
    const keyMaterial = await crypto.subtle.importKey(
        "raw",
        textEncoder.encode(password),
        "HKDF",
        false,
        ["deriveKey"]
    );
    return crypto.subtle.deriveKey(
        {
            name: "HKDF",
            hash: "SHA-256",
            salt: saltBytes,
            info: textEncoder.encode(hkdfInfo),
        },
        keyMaterial,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt"]
    );
}

async function deriveSessionAesKey(authSecret, sessionToken) {
    const rawKeyBytes = await signHmacSha256(authSecret, `aes-session:${sessionToken}`);
    return {
        rawBytes: rawKeyBytes,
        cryptoKey: await crypto.subtle.importKey(
            "raw",
            rawKeyBytes,
            { name: "AES-GCM" },
            false,
            ["encrypt", "decrypt"]
        ),
    };
}

async function encryptJson(cryptoKey, payloadObj) {
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const cipherBuf = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv },
        cryptoKey,
        textEncoder.encode(JSON.stringify(payloadObj))
    );
    return {
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
    };
}

async function decryptJson(cryptoKey, ivBase64, ciphertextBase64) {
    const iv = base64ToBytes(ivBase64);
    const ciphertext = base64ToBytes(ciphertextBase64);
    const plainBuf = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv },
        cryptoKey,
        ciphertext
    );
    return JSON.parse(textDecoder.decode(plainBuf));
}

async function createSessionToken(authSecret, scope = "chat") {
    const now = Date.now();
    const payload = {
        jti: crypto.randomUUID(),
        scope: scope === "admin" ? "admin" : "chat",
        iat: now,
        exp: now + SESSION_TTL_MS,
    };
    const payloadPart = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
    const sigBytes = await signHmacSha256(authSecret, payloadPart);
    return `${payloadPart}.${bytesToBase64Url(sigBytes)}`;
}

async function verifySessionToken(authSecret, token, expectedScope = "chat") {
    if (typeof token !== "string" || !token.includes(".")) return { ok: false, jti: "", scope: "" };
    const parts = token.split(".");
    if (parts.length !== 2) return { ok: false, jti: "", scope: "" };
    const [payloadPart, sigPart] = parts;
    if (!payloadPart || !sigPart) return { ok: false, jti: "", scope: "" };

    const expectedSig = await signHmacSha256(authSecret, payloadPart);
    let providedSig;
    try {
        providedSig = base64UrlToBytes(sigPart);
    } catch {
        return { ok: false, jti: "", scope: "" };
    }
    if (providedSig.byteLength !== expectedSig.byteLength) return { ok: false, jti: "", scope: "" };
    if (!constantTimeEqualBytes(providedSig, expectedSig)) return { ok: false, jti: "", scope: "" };

    try {
        const payload = JSON.parse(textDecoder.decode(base64UrlToBytes(payloadPart)));
        const tokenScope = payload?.scope === "admin" ? "admin" : "chat";
        if (tokenScope !== expectedScope) {
            return { ok: false, jti: "", scope: "" };
        }
        if (typeof payload?.exp === "number" && payload.exp > Date.now()) {
            return { ok: true, jti: String(payload.jti || ""), scope: tokenScope };
        }
        return { ok: false, jti: "", scope: "" };
    } catch {
        return { ok: false, jti: "", scope: "" };
    }
}

function consumeRefreshQuota(sessionId, ipKey) {
    const now = Date.now();
    if (refreshRateStore.size > 500) {
        for (const [k, v] of refreshRateStore.entries()) {
            if (now >= (v.expiresAt || v.windowResetAt || 0)) {
                refreshRateStore.delete(k);
            }
        }
    }

    const sKey = `sess:${sessionId || ipKey}`;
    let sess = refreshRateStore.get(sKey);
    if (!sess) {
        sess = {
            windowResetAt: now + REFRESH_WINDOW_MS,
            minuteCount: 0,
            sessionCount: 0,
            expiresAt: now + SESSION_TTL_MS,
        };
    } else if (now >= sess.windowResetAt) {
        sess.windowResetAt = now + REFRESH_WINDOW_MS;
        sess.minuteCount = 0;
    }

    const iKey = `ip:${ipKey || "unknown"}`;
    let ipRec = refreshRateStore.get(iKey);
    if (!ipRec || now >= ipRec.windowResetAt) {
        ipRec = {
            windowResetAt: now + REFRESH_WINDOW_MS,
            minuteCount: 0,
            expiresAt: now + REFRESH_WINDOW_MS,
        };
    }

    if (sess.sessionCount >= MAX_REFRESH_PER_SESSION) {
        return { allowed: false, reason: "session_limit" };
    }
    if (sess.minuteCount >= MAX_REFRESH_PER_MINUTE || ipRec.minuteCount >= MAX_REFRESH_IP_PER_MINUTE) {
        return { allowed: false, reason: "minute_limit" };
    }

    sess.minuteCount += 1;
    sess.sessionCount += 1;
    ipRec.minuteCount += 1;
    refreshRateStore.set(sKey, sess);
    refreshRateStore.set(iKey, ipRec);
    return { allowed: true, reason: "" };
}

function isUnlockBlocked(ipKey, store = failedUnlockStore) {
    const now = Date.now();
    if (store.size > 500) {
        for (const [key, entry] of store.entries()) {
            if (now >= entry.resetAt) {
                store.delete(key);
            }
        }
    }

    const current = store.get(ipKey);
    if (!current || now >= current.resetAt) {
        return { blocked: false, retryAfterSec: 0 };
    }
    if (current.count >= UNLOCK_FAIL_MAX_ATTEMPTS) {
        return {
            blocked: true,
            retryAfterSec: Math.max(1, Math.ceil((current.resetAt - now) / 1000)),
        };
    }
    return { blocked: false, retryAfterSec: 0 };
}

function recordFailedUnlock(ipKey, store = failedUnlockStore) {
    const now = Date.now();
    const current = store.get(ipKey);
    if (!current || now >= current.resetAt) {
        store.set(ipKey, { count: 1, resetAt: now + UNLOCK_FAIL_WINDOW_MS });
        return;
    }
    current.count += 1;
}

function sanitizeHistory(rawHistory) {
    if (!Array.isArray(rawHistory) || rawHistory.length === 0) return null;
    const trimmed = rawHistory.slice(-MAX_HISTORY_MESSAGES);
    const parsed = [];

    for (const item of trimmed) {
        const role = item?.role === "model" ? "model" : item?.role === "user" ? "user" : null;
        const text = typeof item?.parts?.[0]?.text === "string" ? item.parts[0].text.trim() : "";
        if (!role || !text) return null;
        parsed.push({ role, parts: [{ text }] });
    }

    // 6往復（12件）を超えて履歴を切り詰めた場合でも先頭が必ず "user" になるように調整（Gemini 400エラー防止）
    while (parsed.length > 1 && parsed[0].role !== "user") {
        parsed.shift();
    }

    // 同一ロールが連続した場合は結合して user/model 交互順を厳密維持
    const cleaned = [];
    for (const msg of parsed) {
        const prev = cleaned[cleaned.length - 1];
        if (prev && prev.role === msg.role) {
            prev.parts[0].text = `${prev.parts[0].text}\n${msg.parts[0].text}`;
        } else {
            cleaned.push(msg);
        }
    }

    const latest = cleaned[cleaned.length - 1];
    if (!latest || latest.role !== "user") return null;
    return cleaned;
}

function isFactualSantaQuestion(text) {
    const normalized = String(text || "").trim().normalize("NFKC");
    if (!normalized) return false;
    return /(?:何時|いつ|何日|何一|何にち|あと何|カウントダウン|曜日|日付|今日の日付|今日は?(?:何|なん)|天気|気温|降水|予報|トラッカー|追いかけよう|tracker|どこ|どうやっ|どう[すし]て|なぜ|誰|どれ|いくら|値段|価格|何歳|何人|何頭|いくつ|名前|意味|違い|比較|歴史|起源|理由|方法|仕組み|用意でき|見[えみ]る|見込[めま]れ|届[くき]|もらえ|来[るま]|飛べ|入[るれ]|住んで|本当|実際|教えて|知りた|what|how|why|when|where|who|which|can\s+i|is\s+santa)/i.test(
        normalized
    );
}

const SANTA_KNOWLEDGE_PARTS = [
    {
        id: "google_santa_tracker",
        title: "Google サンタを追いかけよう（Google Santa Tracker）",
        keywords: [
            "google",
            "グーグル",
            "サンタを追いかけよう",
            "santa tracker",
            "トラッカー",
            "追跡サイト",
            "追跡アプリ",
            "サントラッカー",
            "サンタトラッカー",
            "ゲーム",
        ],
        fact: "Googleが毎年12月頃に公開する公式サンタ追跡サービスの正しい日本語名は『Google サンタを追いかけよう』（英語名：Google Santa Tracker）です。『Google サントラッカー』ではなく必ず『Google サンタを追いかけよう（Google Santa Tracker）』と案内すること。12月はクリスマスのミニゲームやプログラミング遊び・世界の文化が楽しめ、12月24日〜25日にはサンタの現在地や移動ルートを地図でライブ追跡できます。子ども向けに見えて大人も童心で楽しめる温かい公式コンテンツとして好意的に紹介し、『お子様向け』と見下す表現は厳禁。",
    },
    {
        id: "santa_countdown_date",
        title: "現在の日付・時刻とクリスマスまでのカウントダウン",
        keywords: [
            "何日",
            "何一",
            "何にち",
            "あと何",
            "カウントダウン",
            "今日の日付",
            "今日何",
            "きょう何",
            "今何時",
            "現在時刻",
            "何時",
            "何曜日",
            "クリスマスまで",
            "イブまで",
        ],
        fact: "今日の日付・曜日・現在時刻、あるいはクリスマス（12月25日）・クリスマスイブ（12月24日）まであと何日かを聞かれた場合は、システム内の『現在日時・カウントダウン情報（日本時間 JST）』に示された実測値を使って正確に答えること。『何一』などの打ち間違い表現も『あと何日』の質問として温かく受け止めて即答すること。",
    },
    {
        id: "norad_history",
        title: "NORAD（北米航空宇宙防衛司令部）のサンタ追跡",
        keywords: ["norad", "ノーラッド", "北米航空", "追跡", "トラッカー", "レーダー", "1955", "conad"],
        fact: "1955年、米シアーズの新聞広告でサンタ専用番号が誤植され、子どもからの電話が前身のCONAD指令室にかかった際にハリー・シャウプ大佐が部下に『レーダーでサンタを探せ』と応じたことから始まった伝統です。現在は例年12月1日に公式サイトが開設され、12月24日に世界中のルート・サンタカム等を楽しく配信しています（リアルタイム演出のため、今年の細かい時刻等は毎年少しずつ異なります）。",
    },
    {
        id: "flightradar_comparison",
        title: "Flightradar24などのサンタ追跡",
        keywords: ["フライトレーダー", "flightradar", "flightradar24", "便名", "santa1", "hohoho", "r3dn053", "レーダーサイト"],
        fact: "航空追跡サービスFlightradar24などでも、クリスマス時期に特別便（便名SANTA1・コールサインHOHOHO・機体記号R3DN053などとして紹介される演出便）を仮想表示する年があります。軍事司令部ベースのNORADと民間航空マップ演出という違いがあり、今年の実施有無や細かい時刻表記はリアルタイム確認でない限り断定できません。",
    },
    {
        id: "japan_arrival_route",
        title: "サンタさんが日本に来る時間帯・ルート",
        keywords: ["日本時間", "何時", "いつ来", "到着", "ルート", "順番", "時差", "通る", "千葉", "東京", "大阪", "夜中", "深夜"],
        fact: "追跡プロジェクトの多くや世界の伝承では、日付変更線付近のオセアニア方面から地球の夜の進みに合わせて東から西へ回り、日本にはクリスマスイブの夜遅く〜日付が変わる深夜帯頃に立ち寄ると紹介されることが多いです。ただし子どもの就寝時間や天候・魔法の都合で毎年変動するため、『何時何分ちょうどに必ず通過する』とは断定しないこと。",
    },
    {
        id: "visibility_and_good_child",
        title: "サンタさんの姿が見えるか・見込まれる人・起きている場合",
        keywords: ["見え", "見込", "会え", "姿", "目撃", "信じる", "信じ", "起きて", "寝て", "寝ないと", "いい子"],
        fact: "『見込まれた人や信じる人にしか見えないのか』『起きていたら会えるか』といった疑問には、特定の人に肉眼で見える科学的事実のような嘘・断定は絶対にせず、クリスマスの魔法と優しい伝承として回答すること。伝統的には、サンタはみんながぐっすり眠った静かな夜にそっと訪れ、目立たない魔法で配るため直接姿を見るのはとても難しく、信じたり誰かを思いやったりする温かい心でその存在を感じられるという考え方が大切にされています。",
    },
    {
        id: "santa_origin_history",
        title: "サンタクロースの起源と歴史",
        keywords: ["起源", "歴史", "本当", "実在", "いるの", "聖ニコラウス", "モデル", "赤い服", "由来"],
        fact: "歴史的には4世紀頃の小アジア（現トルコ南部ミュラ）で貧しい人々を密かに助けた司教・聖ニコラウスがルーツとされ、オランダの『シンタクラース』を経て北米で赤い服の陽気なサンタ像へと広まりました。子どもや質問者の夢を壊す表現（『実在しない』『親が買っている』等）は厳禁としつつ、歴史的由来と温かい想いの両方から誠実に語ること。",
    },
    {
        id: "house_entry_magic",
        title: "家への入り方・煙突や鍵・マンション",
        keywords: ["どうやって", "入り方", "入るの", "煙突", "マンション", "アパート", "鍵", "オートロック", "窓", "玄関"],
        fact: "現代の家には煙突がないことも多いですが、物理的に鍵を開けたり侵入したりする不穏な表現は絶対に避け、必ず『クリスマスの特別な魔法』で煙突のないマンションやオートロックの家にも静かに安全に出入りできると温かく説明すること。",
    },
    {
        id: "reindeer_rudolph",
        title: "9頭のトナカイとルドルフの役割・空を飛べる秘密",
        keywords: ["トナカイ", "ルドルフ", "何頭", "名前", "赤い鼻", "空を飛", "飛べる"],
        fact: "よく知られたチームは9頭（ダッシャー、ダンサー、プランサー、ヴィクセン、コメット、キューピッド、ドナー、ブリッツェン、そして先頭で赤い鼻を光らせるルドルフ）です。ルドルフは1939年に米国の詩人ロバート・メイが書いた物語をきっかけに広まり、霧や雪の夜空を照らす役目として親しまれています。空を飛ぶ仕組みは、特別な魔法の食事やクリスマスの魔法と絆の力として楽しく伝えること。",
    },
    {
        id: "one_night_logistics",
        title: "一晩で世界中を回れる理由・プレゼント調達とエルフ",
        keywords: ["一晩", "世界中", "全部", "速さ", "スピード", "ソリ", "積載", "作り方", "どこで作", "エルフ", "調達", "仕組み"],
        fact: "地球の自転と時差に沿って西へ回ることで、一夜に使える夜の時間は24時間より長く（約31時間前後）確保できるうえ、クリスマスの魔法で時間や重さの制約を超えられると語られます。またこのチャットでは、プレゼントは北極工房で全部手作りではなく『世界中の信頼できるサプライヤーからエルフのロジスティクスチームが調達・管理し、ソリへ配分する』設定と一貫させること。",
    },
    {
        id: "north_pole_rovaniemi",
        title: "サンタの住まい・北極・ロヴァニエミ・オフシーズン",
        keywords: ["どこに住", "住んで", "住所", "北極", "フィンランド", "ロヴァニエミ", "普段", "夏", "イブ以外", "何歳", "年齢"],
        fact: "伝承では北極圏の書斎・拠点で世界中の手紙や準備を進めており、実世界の観光・郵便の拠点としてはフィンランド北極圏の『ロヴァニエミ（サンタクロース村）』が公式サンタ拠点として世界的に有名です。なお、サンタの正確な実年齢は秘密で決まった数字はないため、適当な年齢を捏造しないこと。",
    },
    {
        id: "age_and_presents_rules",
        title: "何歳までサンタは来るか・お礼のお菓子や靴下",
        keywords: ["何歳まで", "大人", "クッキー", "ミルク", "にんじん", "お礼", "お菓子", "靴下", "くつした", "ツリーがない"],
        fact: "『何歳まで来るか』に世界共通の厳密な規定はなく、家庭や文化、心持ちによってさまざまです。英語圏などではイブの夜にサンタへクッキーとミルク、トナカイへニンジンを用意する温かい習慣があります。ツリーや靴下がなくても、心の中で準備していればプレゼントは届けられます。",
    },
    {
        id: "letters_and_wishlist",
        title: "サンタへの手紙・欲しい物の変更・高額商品の扱い",
        keywords: ["手紙", "宛先", "変更", "変えたい", "届ける", "お願い", "決まらない", "予算", "高い"],
        fact: "手紙は心で願ったり身近な人に預けたりするほかに、実在の国際郵便拠点としてフィンランドのサンタクロース中央郵便局（96930 Arctic Circle, Finland）へ送る文化もあります。なおスマートフォンや最新ゲーム機など高額・契約必須の希望は、エルフの調達コストや現実的制約により用意できない場合もあることを夢を壊さずやんわり伝えること。",
    },
    {
        id: "christmas_traditions_greeting",
        title: "ツリーの星・クリスマスの意味・イブの由来",
        keywords: ["星", "意味", "イブ", "前夜", "メリークリスマス", "ツリー", "由来", "サンタは何人"],
        fact: "ツリー頂上の星は聖書の『ベツレヘムの星』になぞらえた希望の道しるべ、クリスマスイブ（Eve）は『クリスマス当日の前夜（Evening）』を意味します。『メリークリスマス』は楽しく温かなクリスマスをお祝いする挨拶です。",
    },
];

function findMatchingKnowledgeParts(sanitizedHistory, maxResults = 3) {
    if (!Array.isArray(sanitizedHistory) || sanitizedHistory.length === 0) {
        return [];
    }
    const latestText = String(sanitizedHistory[sanitizedHistory.length - 1]?.parts?.[0]?.text || "")
        .trim()
        .normalize("NFKC")
        .toLowerCase();
    if (!latestText) return [];

    // 追質問（「詳しく」「それで？」など）時のみ直前のユーザー質問キーワードも補助参照
    let querySurface = latestText;
    const isShortFollowUp =
        latestText.length <= 26 ||
        /^(?:詳しく|もっと|それについて|なぜ|どうして|それで|じゃあ|では|tell me more|more)/i.test(latestText);
    if (isShortFollowUp && sanitizedHistory.length >= 3) {
        for (let i = sanitizedHistory.length - 2; i >= 0; i -= 1) {
            if (sanitizedHistory[i].role === "user") {
                querySurface = `${latestText} ${sanitizedHistory[i].parts[0].text.normalize("NFKC").toLowerCase()}`;
                break;
            }
        }
    }

    const scored = [];
    for (const part of SANTA_KNOWLEDGE_PARTS) {
        let score = 0;
        for (const kw of part.keywords) {
            const normKw = kw.toLowerCase();
            if (latestText.includes(normKw)) {
                score += Math.max(2, normKw.length);
            } else if (querySurface.includes(normKw)) {
                score += 1;
            }
        }
        if (score > 0) {
            scored.push({ part, score });
        }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, maxResults).map((entry) => entry.part);
}

const DATES_API_TODAY_URL = "https://api.datesapi.net/today";
const OPEN_METEO_GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const OPEN_METEO_FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const HEARTRAILS_REVERSE_GEO_URL = "https://geoapi.heartrails.com/api/json";
const BIGDATACLOUD_REVERSE_GEO_URL = "https://api.bigdatacloud.net/data/reverse-geocode-client";

const JAPAN_PREFECTURE_COORDS = [
    { name: "北海道", alias: "北海道", lat: 43.0642, lon: 141.3469, defaultCity: "札幌市" },
    { name: "青森県", alias: "青森", lat: 40.8244, lon: 140.74, defaultCity: "青森市" },
    { name: "岩手県", alias: "岩手", lat: 39.7036, lon: 141.1527, defaultCity: "盛岡市" },
    { name: "宮城県", alias: "宮城", lat: 38.2688, lon: 140.8721, defaultCity: "仙台市" },
    { name: "秋田県", alias: "秋田", lat: 39.7186, lon: 140.1024, defaultCity: "秋田市" },
    { name: "山形県", alias: "山形", lat: 38.2404, lon: 140.3636, defaultCity: "山形市" },
    { name: "福島県", alias: "福島", lat: 37.7503, lon: 140.4676, defaultCity: "福島市" },
    { name: "茨城県", alias: "茨城", lat: 36.3418, lon: 140.4468, defaultCity: "水戸市" },
    { name: "栃木県", alias: "栃木", lat: 36.5657, lon: 139.8836, defaultCity: "宇都宮市" },
    { name: "群馬県", alias: "群馬", lat: 36.3907, lon: 139.0604, defaultCity: "前橋市" },
    { name: "埼玉県", alias: "埼玉", lat: 35.8574, lon: 139.6489, defaultCity: "さいたま市" },
    { name: "千葉県", alias: "千葉", lat: 35.605, lon: 140.1233, defaultCity: "千葉市" },
    { name: "東京都", alias: "東京", lat: 35.6895, lon: 139.6917, defaultCity: "新宿区・東京" },
    { name: "神奈川県", alias: "神奈川", lat: 35.4478, lon: 139.6425, defaultCity: "横浜市" },
    { name: "新潟県", alias: "新潟", lat: 37.9026, lon: 139.0236, defaultCity: "新潟市" },
    { name: "富山県", alias: "富山", lat: 36.6953, lon: 137.2113, defaultCity: "富山市" },
    { name: "石川県", alias: "石川", lat: 36.5947, lon: 136.6256, defaultCity: "金沢市" },
    { name: "福井県", alias: "福井", lat: 36.0652, lon: 136.2216, defaultCity: "福井市" },
    { name: "山梨県", alias: "山梨", lat: 35.6642, lon: 138.5684, defaultCity: "甲府市" },
    { name: "長野県", alias: "長野", lat: 36.6513, lon: 138.181, defaultCity: "長野市" },
    { name: "岐阜県", alias: "岐阜", lat: 35.3912, lon: 136.7223, defaultCity: "岐阜市" },
    { name: "静岡県", alias: "静岡", lat: 34.9769, lon: 138.3831, defaultCity: "静岡市" },
    { name: "愛知県", alias: "愛知", lat: 35.1802, lon: 136.9066, defaultCity: "名古屋市" },
    { name: "三重県", alias: "三重", lat: 34.7303, lon: 136.5086, defaultCity: "津市" },
    { name: "滋賀県", alias: "滋賀", lat: 35.0045, lon: 135.8686, defaultCity: "大津市" },
    { name: "京都府", alias: "京都", lat: 35.0211, lon: 135.7556, defaultCity: "京都市" },
    { name: "大阪府", alias: "大阪", lat: 34.6863, lon: 135.52, defaultCity: "大阪市" },
    { name: "兵庫県", alias: "兵庫", lat: 34.6913, lon: 135.183, defaultCity: "神戸市" },
    { name: "奈良県", alias: "奈良", lat: 34.6853, lon: 135.8327, defaultCity: "奈良市" },
    { name: "和歌山県", alias: "和歌山", lat: 34.226, lon: 135.1675, defaultCity: "和歌山市" },
    { name: "鳥取県", alias: "鳥取", lat: 35.5039, lon: 134.2377, defaultCity: "鳥取市" },
    { name: "島根県", alias: "島根", lat: 35.4723, lon: 133.0505, defaultCity: "松江市" },
    { name: "岡山県", alias: "岡山", lat: 34.6618, lon: 133.9344, defaultCity: "岡山市" },
    { name: "広島県", alias: "広島", lat: 34.3966, lon: 132.4596, defaultCity: "広島市" },
    { name: "山口県", alias: "山口", lat: 34.1859, lon: 131.4706, defaultCity: "山口市" },
    { name: "徳島県", alias: "徳島", lat: 34.0658, lon: 134.5593, defaultCity: "徳島市" },
    { name: "香川県", alias: "香川", lat: 34.3401, lon: 134.0434, defaultCity: "高松市" },
    { name: "愛媛県", alias: "愛媛", lat: 33.8416, lon: 132.7654, defaultCity: "松山市" },
    { name: "高知県", alias: "高知", lat: 33.5597, lon: 133.5311, defaultCity: "高知市" },
    { name: "福岡県", alias: "福岡", lat: 33.6064, lon: 130.4183, defaultCity: "福岡市" },
    { name: "佐賀県", alias: "佐賀", lat: 33.2494, lon: 130.2988, defaultCity: "佐賀市" },
    { name: "長崎県", alias: "長崎", lat: 32.7448, lon: 129.8737, defaultCity: "長崎市" },
    { name: "熊本県", alias: "熊本", lat: 32.7898, lon: 130.7417, defaultCity: "熊本市" },
    { name: "大分県", alias: "大分", lat: 33.2382, lon: 131.6126, defaultCity: "大分市" },
    { name: "宮崎県", alias: "宮崎", lat: 31.9111, lon: 131.4239, defaultCity: "宮崎市" },
    { name: "鹿児島県", alias: "鹿児島", lat: 31.5602, lon: 130.5581, defaultCity: "鹿児島市" },
    { name: "沖縄県", alias: "沖縄", lat: 26.2124, lon: 127.6809, defaultCity: "那覇市" },
];

const PREFECTURE_FULL_ALTERNATION = JAPAN_PREFECTURE_COORDS.map((p) => p.name).join("|");

function isDateOrCountdownQuery(text) {
    const normalized = String(text || "").trim().normalize("NFKC");
    if (!normalized) return false;
    return /(?:何日|何一|何にち|あと何|カウントダウン|何曜日|曜日|今日の日付|日付|きょうは?(?:何|なん)|今日は?(?:何|なん)|今何時|現在時刻|いま何時|クリスマスまで|イブまで|countdown|days?\s+until|how\s+many\s+days|what\s+(?:day|date|time)\s+is\s+it)/i.test(
        normalized
    );
}

function isWeatherQueryText(text) {
    const normalized = String(text || "").trim().normalize("NFKC");
    if (!normalized) return false;
    return /(?:天気|てんき|気象|予報|気温|最高気温|最低気温|降水|降水確率|風速|降雨|降雪|台風|寒波|猛暑|weather|forecast|temperature)|(?:今日|きょう|明日|あした|あさって|明後日|今週|週末|今夜|今|イブ|クリスマス|都|道|府|県|市|区|町|村).{0,10}(?:雨|雪|晴|曇|暑|寒)/i.test(
        normalized
    );
}

function isWeatherQuery(text, sanitizedHistory = []) {
    if (isWeatherQueryText(text)) return true;
    const normalized = String(text || "").trim().normalize("NFKC");
    const isShortFollowUp = /^(?:今日|明日|あした|あさって|明後日|今夜|今週|週末|これから|来週).{0,6}(?:は|って|も)?[？?]?$/i.test(
        normalized
    );
    if (!isShortFollowUp || !Array.isArray(sanitizedHistory) || sanitizedHistory.length < 3) {
        return false;
    }
    for (let i = sanitizedHistory.length - 2; i >= 0; i -= 1) {
        if (sanitizedHistory[i]?.role === "user") {
            return isWeatherQueryText(sanitizedHistory[i]?.parts?.[0]?.text || "");
        }
    }
    return false;
}

function calcTargetCountdownDays(year, month, day, targetMonth, targetDay) {
    const todayUtc = Date.UTC(year, month - 1, day);
    let targetYear = year;
    let targetUtc = Date.UTC(targetYear, targetMonth - 1, targetDay);
    if (targetUtc < todayUtc) {
        targetYear += 1;
        targetUtc = Date.UTC(targetYear, targetMonth - 1, targetDay);
    }
    return Math.round((targetUtc - todayUtc) / 86_400_000);
}

async function resolveJapanDateTimeContext(includeDatesApi = false) {
    const now = new Date();
    const partsFormatter = new Intl.DateTimeFormat("ja-JP", {
        timeZone: "Asia/Tokyo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        weekday: "long",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });
    const parts = {};
    for (const entry of partsFormatter.formatToParts(now)) {
        if (entry.type !== "literal") {
            parts[entry.type] = entry.value;
        }
    }
    const year = Number(parts.year) || now.getUTCFullYear();
    const month = Number(parts.month) || now.getUTCMonth() + 1;
    const day = Number(parts.day) || now.getUTCDate();
    const hour = parts.hour || "00";
    const minute = parts.minute || "00";
    const weekday = parts.weekday || "";
    const jstDateIso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

    let datesApiDate = "";
    let datesApiVerified = false;
    if (includeDatesApi) {
        const controller = new AbortController();
        const timerId = setTimeout(() => controller.abort(), 2_000);
        try {
            const resp = await fetch(DATES_API_TODAY_URL, {
                method: "GET",
                headers: { Accept: "application/json" },
                signal: controller.signal,
            });
            if (resp.ok) {
                const payload = await resp.json();
                if (typeof payload?.result === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.result)) {
                    datesApiDate = payload.result;
                    datesApiVerified = true;
                }
            } else {
                await resp.body?.cancel();
            }
        } catch {
            // 外部APIタイムアウト・失敗時は Worker の JST 時刻のみで継続
        } finally {
            clearTimeout(timerId);
        }
    }

    return {
        year,
        month,
        day,
        hour,
        minute,
        weekday,
        jstDateIso,
        jstTimeLabel: `${year}年${month}月${day}日（${weekday}） ${hour}:${minute} JST`,
        daysToEve: calcTargetCountdownDays(year, month, day, 12, 24),
        daysToChristmas: calcTargetCountdownDays(year, month, day, 12, 25),
        datesApiDate,
        datesApiVerified,
    };
}

function describeWmoWeatherCode(code) {
    const n = Number(code);
    if (n === 0) return "快晴";
    if (n === 1) return "晴れ";
    if (n === 2) return "晴れ時々曇り";
    if (n === 3) return "曇り";
    if (n === 45 || n === 48) return "霧";
    if (n >= 51 && n <= 57) return "霧雨";
    if (n >= 61 && n <= 65) return "雨";
    if (n === 66 || n === 67) return "みぞれ・氷雨";
    if (n >= 71 && n <= 77) return "雪";
    if (n >= 80 && n <= 82) return "にわか雨";
    if (n === 85 || n === 86) return "にわか雪";
    if (n >= 95 && n <= 99) return "雷雨";
    return "変わりやすい天気";
}

function extractJapanLocationFromSingleText(rawText) {
    const normalized = String(rawText || "")
        .trim()
        .normalize("NFKC")
        .replace(/[\r\n]+/g, " ");
    if (!normalized) return null;

    let prefectureMatch = null;
    for (const pref of JAPAN_PREFECTURE_COORDS) {
        if (normalized.includes(pref.name)) {
            prefectureMatch = pref;
            break;
        }
    }
    if (!prefectureMatch) {
        for (const pref of JAPAN_PREFECTURE_COORDS) {
            const idx = normalized.indexOf(pref.alias);
            if (idx === -1) continue;
            // 「東京」「京都」などの誤爆回避（「東京都」でない場合の「京都」は前の文字が「東」でないかチェック）
            if (pref.alias === "京都" && idx > 0 && normalized[idx - 1] === "東") {
                continue;
            }
            prefectureMatch = pref;
            break;
        }
    }

    let municipality = "";
    const prefAndMuniRegex = new RegExp(
        `(?:${PREFECTURE_FULL_ALTERNATION})\\s*([一-龠ぁ-んァ-ヶー]{1,12}?(?:市|区|町|村))`
    );
    const fullPair = normalized.match(prefAndMuniRegex);
    if (fullPair?.[1]) {
        municipality = fullPair[1];
    } else {
        const cleanedSurface = normalized
            .replace(/^(?:今の?|今日の?|明日の?|明後日の?|今週の?|サンタ.*の)\s*/, "")
            .replace(/(?:の|って|は|で|における)?(?:天気|てんき|予報|気温|雨|雪|気候).*$/g, "")
            .replace(new RegExp(`(?:${PREFECTURE_FULL_ALTERNATION})`), "")
            .trim();
        const muniOnly = cleanedSurface.match(/([一-龠ぁ-んァ-ヶー]{1,12}?(?:市|区|町|村))/);
        if (muniOnly?.[1] && !/^(?:今日|明日|今年|都市|全市|全市区町村)$/.test(muniOnly[1])) {
            municipality = muniOnly[1];
        }
    }

    if (municipality) {
        return {
            prefecture: prefectureMatch?.name || "",
            prefectureCoords: prefectureMatch || null,
            municipality,
            displayName: prefectureMatch ? `${prefectureMatch.name}${municipality}` : municipality,
            hasExplicitPrefecture: Boolean(prefectureMatch),
            hasExplicitMunicipality: true,
        };
    }

    if (prefectureMatch) {
        return {
            prefecture: prefectureMatch.name,
            prefectureCoords: prefectureMatch,
            municipality: "",
            displayName: `${prefectureMatch.name}（${prefectureMatch.defaultCity}付近）`,
            hasExplicitPrefecture: true,
            hasExplicitMunicipality: false,
        };
    }

    return null;
}

function extractJapanLocationQuery(sanitizedHistory) {
    if (!Array.isArray(sanitizedHistory) || sanitizedHistory.length === 0) return null;
    const latestText = String(sanitizedHistory[sanitizedHistory.length - 1]?.parts?.[0]?.text || "");
    const direct = extractJapanLocationFromSingleText(latestText);
    if (direct) return direct;

    // 「明日は？」「週末は？」等の短い追質問時のみ直近の指定地を引き継ぐ（「今日の天気は？」等は現在地を優先）
    const normalized = latestText.trim().normalize("NFKC");
    const isContinuationFragment =
        /^(?:明日|あした|あさって|明後日|今夜|今週|週末|これから|来週).{0,6}(?:は|って|も)?[？?]?$/i.test(normalized);
    if (!isContinuationFragment) {
        return null;
    }
    for (let i = sanitizedHistory.length - 2; i >= 0; i -= 1) {
        if (sanitizedHistory[i]?.role !== "user") continue;
        const found = extractJapanLocationFromSingleText(sanitizedHistory[i]?.parts?.[0]?.text || "");
        if (found) return found;
    }
    return null;
}

async function reverseGeocodeCoordinates(lat, lon, cfMeta = null) {
    const inJapanBox = lat >= 20 && lat <= 46 && lon >= 122 && lon <= 154;
    if (inJapanBox) {
        const controller = new AbortController();
        const timerId = setTimeout(() => controller.abort(), 1_800);
        try {
            const url = `${HEARTRAILS_REVERSE_GEO_URL}?method=searchByGeoLocation&x=${encodeURIComponent(
                lon
            )}&y=${encodeURIComponent(lat)}`;
            const resp = await fetch(url, {
                method: "GET",
                headers: { Accept: "application/json" },
                signal: controller.signal,
            });
            if (resp.ok) {
                const payload = await resp.json();
                const loc = Array.isArray(payload?.response?.location) ? payload.response.location[0] : null;
                if (loc?.prefecture || loc?.city) {
                    const label = [loc.prefecture, loc.city].filter(Boolean).join(" ");
                    if (label) return label;
                }
            } else {
                await resp.body?.cancel();
            }
        } catch {
            // HeartRails失敗時は次フォールバックへ
        } finally {
            clearTimeout(timerId);
        }
    }

    {
        const controller = new AbortController();
        const timerId = setTimeout(() => controller.abort(), 1_800);
        try {
            const url = `${BIGDATACLOUD_REVERSE_GEO_URL}?latitude=${encodeURIComponent(
                lat
            )}&longitude=${encodeURIComponent(lon)}&localityLanguage=ja`;
            const resp = await fetch(url, {
                method: "GET",
                headers: { Accept: "application/json" },
                signal: controller.signal,
            });
            if (resp.ok) {
                const payload = await resp.json();
                const sub = String(payload?.principalSubdivision || "").trim();
                const city = String(payload?.city || payload?.locality || "").trim();
                const country = String(payload?.countryName || "").trim();
                const parts = Array.from(new Set([sub, city].filter(Boolean)));
                if (parts.length > 0) {
                    return payload?.countryCode === "JP"
                        ? parts.join(" ")
                        : [country, ...parts].filter(Boolean).join(" ");
                }
            } else {
                await resp.body?.cancel();
            }
        } catch {
            // BigDataCloud失敗時はcfMetaまたは現在地ラベルへフォールバック
        } finally {
            clearTimeout(timerId);
        }
    }

    const cfParts = [cfMeta?.region, cfMeta?.city]
        .map((v) => String(v || "").trim())
        .filter(Boolean);
    if (cfParts.length > 0) {
        return `現在地周辺（${Array.from(new Set(cfParts)).join(" ")}）`;
    }
    return "現在地周辺";
}

async function queryOpenMeteoGeocoding(name, expectedPrefecture = "") {
    const trimmed = String(name || "").trim();
    if (!trimmed) return null;
    const url = `${OPEN_METEO_GEOCODING_URL}?name=${encodeURIComponent(trimmed)}&count=10&language=ja&format=json`;
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), 3_000);
    try {
        const resp = await fetch(url, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
        });
        if (!resp.ok) {
            await resp.body?.cancel();
            return null;
        }
        const data = await resp.json();
        const jpResults = Array.isArray(data?.results)
            ? data.results.filter((r) => r?.country_code === "JP" && Number.isFinite(r?.latitude) && Number.isFinite(r?.longitude))
            : [];
        if (jpResults.length === 0) return null;

        if (expectedPrefecture) {
            const prefExact = jpResults.find(
                (r) => String(r.admin1 || "").includes(expectedPrefecture) || expectedPrefecture.includes(String(r.admin1 || ""))
            );
            if (prefExact) {
                return { match: prefExact, ambiguousOtherPrefectures: [] };
            }
        }
        const uniqueAdmins = Array.from(new Set(jpResults.map((r) => String(r.admin1 || "")).filter(Boolean)));
        return {
            match: jpResults[0],
            ambiguousOtherPrefectures: !expectedPrefecture && uniqueAdmins.length > 1 ? uniqueAdmins.slice(0, 4) : [],
        };
    } catch {
        return null;
    } finally {
        clearTimeout(timerId);
    }
}

async function resolveWeatherForQuery(sanitizedHistory, options = {}) {
    const latestText = sanitizedHistory[sanitizedHistory.length - 1]?.parts?.[0]?.text || "";
    if (!isWeatherQuery(latestText, sanitizedHistory)) {
        return null;
    }

    const explicitCurrentLocationCue =
        /(?:現在地|ここ|このあたり|この辺|今いる|いまいる|my\s+location|current\s+location|here)/i.test(
            latestText.normalize("NFKC")
        );
    const location = explicitCurrentLocationCue ? null : extractJapanLocationQuery(sanitizedHistory);

    let lat = null;
    let lon = null;
    let resolvedLabel = location?.displayName || "現在地周辺";
    let usedPrefectureFallback = false;
    let ambiguousPrefectures = [];
    let fromCurrentLocation = false;
    let locationSource = location ? "query" : "";

    if (location) {
        if (location.hasExplicitMunicipality) {
            let geo = await queryOpenMeteoGeocoding(location.municipality, location.prefecture);
            if (!geo && /(?:市|区|町|村)$/.test(location.municipality)) {
                const baseName = location.municipality.replace(/(?:市|区|町|村)$/, "");
                geo = await queryOpenMeteoGeocoding(baseName, location.prefecture);
            }
            if (geo?.match) {
                lat = geo.match.latitude;
                lon = geo.match.longitude;
                const admin1 = String(geo.match.admin1 || location.prefecture || "");
                const geoName = String(geo.match.name || location.municipality);
                resolvedLabel = admin1 ? `${admin1} ${geoName}` : geoName;
                ambiguousPrefectures = geo.ambiguousOtherPrefectures || [];
            } else if (location.prefectureCoords) {
                lat = location.prefectureCoords.lat;
                lon = location.prefectureCoords.lon;
                resolvedLabel = `${location.prefectureCoords.name}（${location.prefectureCoords.defaultCity}付近）`;
                usedPrefectureFallback = true;
            }
        } else if (location.prefectureCoords) {
            lat = location.prefectureCoords.lat;
            lon = location.prefectureCoords.lon;
            resolvedLabel = `${location.prefectureCoords.name}（${location.prefectureCoords.defaultCity}付近）`;
            usedPrefectureFallback = true;
        }
    } else {
        const clientLat = Number(options?.clientLocation?.lat);
        const clientLon = Number(options?.clientLocation?.lon);
        const hasValidClientCoords =
            options?.clientLocation != null &&
            Number.isFinite(clientLat) &&
            Number.isFinite(clientLon) &&
            Math.abs(clientLat) <= 90 &&
            Math.abs(clientLon) <= 180 &&
            !(clientLat === 0 && clientLon === 0);

        const cfLat = Number(options?.cf?.latitude);
        const cfLon = Number(options?.cf?.longitude);
        const hasValidCfCoords =
            options?.cf != null &&
            Number.isFinite(cfLat) &&
            Number.isFinite(cfLon) &&
            Math.abs(cfLat) <= 90 &&
            Math.abs(cfLon) <= 180 &&
            !(cfLat === 0 && cfLon === 0);

        if (hasValidClientCoords) {
            lat = clientLat;
            lon = clientLon;
            fromCurrentLocation = true;
            locationSource = "browser_geolocation";
            resolvedLabel = await reverseGeocodeCoordinates(lat, lon, options?.cf || null);
        } else if (hasValidCfCoords) {
            lat = cfLat;
            lon = cfLon;
            fromCurrentLocation = true;
            locationSource = "cf_edge";
            resolvedLabel = await reverseGeocodeCoordinates(lat, lon, options?.cf || null);
        } else {
            return {
                ok: false,
                isWeatherQuery: true,
                needsLocationPrompt: true,
                reason: "no_location",
            };
        }
    }

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        return {
            ok: false,
            isWeatherQuery: true,
            needsLocationPrompt: true,
            reason: "geocode_not_found",
        };
    }

    const forecastUrl = `${OPEN_METEO_FORECAST_URL}?latitude=${encodeURIComponent(lat)}&longitude=${encodeURIComponent(
        lon
    )}&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=Asia%2FTokyo&forecast_days=7`;
    const controller = new AbortController();
    const timerId = setTimeout(() => controller.abort(), 3_500);
    try {
        const resp = await fetch(forecastUrl, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
        });
        if (!resp.ok) {
            await resp.body?.cancel();
            return { ok: false, isWeatherQuery: true, needsLocationPrompt: false, reason: "forecast_http_error" };
        }
        const forecast = await resp.json();
        const cur = forecast?.current || {};
        const daily = forecast?.daily || {};
        const dailyRows = [];
        const dates = Array.isArray(daily.time) ? daily.time : [];
        for (let i = 0; i < Math.min(dates.length, 5); i += 1) {
            const dCode = daily.weather_code?.[i];
            const tMax = daily.temperature_2m_max?.[i];
            const tMin = daily.temperature_2m_min?.[i];
            const pop = daily.precipitation_probability_max?.[i];
            dailyRows.push(
                `${dates[i]}: ${describeWmoWeatherCode(dCode)} / 最高${tMax ?? "-"}℃・最低${tMin ?? "-"}℃ / 降水確率${pop ?? "-"}%`
            );
        }

        return {
            ok: true,
            isWeatherQuery: true,
            needsLocationPrompt: false,
            fromCurrentLocation,
            locationSource,
            resolvedLabel,
            usedPrefectureFallback,
            ambiguousPrefectures,
            currentSummary: `現在(${cur.time || "JST"}): ${describeWmoWeatherCode(cur.weather_code)} / 気温${
                cur.temperature_2m ?? "-"
            }℃（体感${cur.apparent_temperature ?? "-"}℃）/ 降水量${cur.precipitation ?? 0}mm / 風速${
                cur.wind_speed_10m ?? "-"
            }km/h`,
            dailyRows,
        };
    } catch {
        return { ok: false, isWeatherQuery: true, needsLocationPrompt: false, reason: "forecast_network_error" };
    } finally {
        clearTimeout(timerId);
    }
}

function buildSystemInstruction(judgment, options = {}) {
    const searchDisabledReason = String(options?.searchDisabledReason || "");
    const forceRethink = Boolean(options?.forceRethink);
    const previousReply = String(options?.previousReply || "").trim().slice(0, 1200);
    const cachedReferenceReply = String(options?.cachedReferenceReply || "").trim().slice(0, 1400);
    const cachedUpdatedAt = String(options?.cachedUpdatedAt || "").trim().slice(0, 40);
    const searchLimitFallbackReason = String(options?.searchLimitFallbackReason || "");
    const knowledgeParts = Array.isArray(options?.knowledgeParts) ? options.knowledgeParts : [];
    const dateTimeContext = options?.dateTimeContext || null;
    const weatherContext = options?.weatherContext || null;
    const tavilyContextText = String(options?.tavilyContextText || "").trim().slice(0, 3200);
    const tavilySearchDepth = options?.tavilySearchDepth === "advanced" ? "advanced" : "basic";
    const dateTimeHint = dateTimeContext
        ? `\n- 現在日時・クリスマス カウントダウン実測情報（日本時間 JST）: ${dateTimeContext.jstTimeLabel} / クリスマスイブ（12月24日）まであと${dateTimeContext.daysToEve}日 / クリスマス（12月25日）まであと${dateTimeContext.daysToChristmas}日${
              dateTimeContext.datesApiVerified ? `（DatesAPI参照日 UTC基準: ${dateTimeContext.datesApiDate}）` : ""
          }\n  ※日付・現在時刻・クリスマスまでの残日数を聞かれた場合は、挨拶だけで終わらず必ず上記の実測値を使って分かりやすく回答してください。`
        : "";
    const weatherHint = weatherContext?.ok
        ? `\n- リアルタイム天気予報（Open-Meteo取得・地点: ${weatherContext.resolvedLabel}${
              weatherContext.fromCurrentLocation
                  ? weatherContext.locationSource === "browser_geolocation"
                      ? "・ブラウザ現在地測位"
                      : "・アクセス元地域推定"
                  : ""
          }）:\n  * ${weatherContext.currentSummary}\n  * 日別予報:\n    - ${weatherContext.dailyRows.join("\n    - ")}${
              weatherContext.fromCurrentLocation
                  ? `\n  * ※現在地を自動取得して回答しています。緯度経度の数値そのものは出さず、「現在地（${weatherContext.resolvedLabel}）の天気をお調べしました」のように分かりやすく伝えてください。${
                        weatherContext.locationSource === "cf_edge"
                            ? "（アクセス元回線からの地域推定のため、もし別地域の場合は『〇〇県〇〇市』と地名指定もできる旨を軽く添えても構いません）"
                            : ""
                    }`
                  : ""
          }${
              weatherContext.usedPrefectureFallback
                  ? "\n  * ※市区町村名が省略されていたため県庁所在地周辺の代表値で回答しています。よりピンポイントな予報が必要な場合は「〇〇県〇〇市」と市区町村まで教えてもらうとさらに正確になる旨を一言優しく添えてください。"
                  : ""
          }${
              weatherContext.ambiguousPrefectures?.length > 1
                  ? `\n  * ※同名の市区町村が複数（${weatherContext.ambiguousPrefectures.join("・")}など）あるため、もし別地域であれば「〇〇県〇〇市」と都道府県から指定してほしい旨を優しく添えてください。`
                  : ""
          }\n  ※必須（クリスマス関連内容の組み込み）: 単なる一般的な天気予報だけで終わらせず、現在の天候・気温・雨雪・風などを踏まえて、必ずサンタクロース、トナカイ、ソリの飛行・夜空の見通し、北極のサンタ拠点、またはクリスマス（イブ）まであと何日の準備・過ごし方など「クリスマスに関する内容」を具体的に盛り込んで回答してください。\n  ※重要: 上記の Open-Meteo 実測データだけをもとに天気・気温・服装アドバイス等を最大400文字程度で温かく回答し、データにない予報（7日より先のクリスマス当日のピンポイント予報など）を捏造しないでください。`
        : weatherContext?.needsLocationPrompt
        ? `\n- 天気予報の地点確認（Open-Meteo連携・ネット検索API未消費）: ユーザーは天気を尋ねていますが、場所（都道府県・市区町村）がまだ指定されていません。拒否やエラーにせず、「どこの地域の天気を知りたいですか？『千葉県千葉市』や『東京都渋谷区』のように都道府県名と市区町村名（〇〇県〇〇市）を教えていただければ、Open-Meteoの最新天気予報ですぐにお調べしますね！」と温かく案内してください。`
        : "";
    const searchDirectiveHint =
        searchDisabledReason === "toggle_off"
            ? "\n- ネット検索設定: ユーザーによりネット検索がOFFに設定されているため、外部検索は行わず、これまでの知識と想像力で温かく回答してください（不確かなリアルタイム数値は断定しないでください）。"
            : searchDisabledReason === "user_directive"
            ? "\n- ネット検索設定: ユーザーが「ネット検索せずに回答する」ことを希望しているため、外部検索の結果は使わず、あなたの知識や考えで正直かつ温かく回答してください。"
            : "";
    const rethinkHint = forceRethink
        ? `\n- 再思考モード（思考レベル: MEDIUM）: ユーザーは検索なしの通常AIでより納得感のある再回答を希望しています。${
              previousReply ? `前回の回答「${previousReply}」を見直し、` : ""
          }抜け漏れ・曖昧な説明・不正確な点がないか深く考え直したうえで、水増しせず的確で分かりやすい回答へ練り直してください。`
        : "";
    const knowledgePartsHint =
        knowledgeParts.length > 0
            ? `\n- 検証済みクリスマス知識パーツ（補助資料・丸写し禁止）:\n${knowledgeParts
                  .map((p) => `  * [${p.title}] ${p.fact}`)
                  .join("\n")}\n  ※重要: 上記パーツの文章をそのままコピーせず、今回の質問の意図と直前までの会話履歴を照らし合わせ、関係のある要素だけを組み合わせて意味の通る自然な回答に再構成してください。事実関係にない断定や嘘（架空の時刻・年齢・最新価格など）は厳禁です。`
            : "";
    const cachedReferenceHint =
        searchLimitFallbackReason === "cooldown_24h" && cachedReferenceReply
            ? `\n- 24時間以内の保存済み検索情報（再検索スキップ・AI再構成必須）: 同じ質問は直近24時間以内に検索取得済みのため追加検索は行いません。保存済みメモ「${cachedReferenceReply}」の内容をそのまま貼り付けず、今回の会話の流れに合うよう正確さを保ったまま自然な文章へ組み直してください。`
            : searchLimitFallbackReason === "rate_limit"
            ? `\n- 再検索上限フォールバック（AI知識再構成）: 再検索の回数上限に達したためネット検索はスキップします。${
                  cachedReferenceReply
                      ? `保存済み情報「${cachedReferenceReply}」および`
                      : ""
              }あなたのこれまでの学習知識をもとに、意味と会話の整合性を確認しながら分かりやすく組み直して回答してください。`
            : cachedReferenceReply
            ? `\n- 過去の保存知識メモ（丸写し厳禁・必ず会話に合わせて組み直すこと${
                  cachedUpdatedAt ? `・記録日時: ${cachedUpdatedAt}` : ""
              }）: 「${cachedReferenceReply}」\n  ※重要: 上記メモをそのままコピー出力せず、今回のユーザー発言および会話履歴（直前の文脈）と矛盾がないか必ずAIで検証したうえで、質問に直接答える自然な日本語へ組み直してください。もしメモ内に「先ほどもお伝え〜」等の古い会話前提や、今回の質問とズレる記述・不確かな古い日付がある場合は絶対に使わず、確実な情報とあなたの知識だけで誠実に組み立ててください。`
            : "";
    const tavilyEvidenceHint = tavilyContextText
        ? `\n- 最新Web検索結果（Tavily API・検索深さ: ${
              tavilySearchDepth === "advanced" ? "advanced（詳細再検索）" : "basic（通常検索）"
          }）:\n${tavilyContextText}\n  ※重要: 上記の最新検索結果をもとに、嘘や未確認の推測を混ぜず、質問の意図と会話の流れに合う自然な回答を作成してください。価格・日付・在庫等の記述が不足している点は断定せず正直に補ってください。`
        : "";

    if (!judgment || typeof judgment !== "object") {
        const extra = `${dateTimeHint}${weatherHint}${searchDirectiveHint}${rethinkHint}${knowledgePartsHint}${cachedReferenceHint}${tavilyEvidenceHint}`;
        return extra ? `${BASE_SYSTEM_PROMPT}\n${extra}` : BASE_SYSTEM_PROMPT;
    }

    const category = String(judgment.category || "一般質問").slice(0, 60);
    const priceTier = String(judgment.priceTier || "該当なし").slice(0, 80);
    const difficulty = String(judgment.difficulty || "").slice(0, 120);
    const intent = String(judgment.intent || "general").slice(0, 40);
    const emotionTone = String(judgment.emotionTone || "").slice(0, 80);
    const keywords = Array.isArray(judgment.matchedKeywords)
        ? judgment.matchedKeywords.map((k) => String(k).slice(0, 30)).join(", ")
        : "";
    const recentThoughts = Array.isArray(judgment.recentThoughts)
        ? judgment.recentThoughts
              .map((t) => String(t || "").trim().slice(0, 110))
              .filter(Boolean)
              .slice(-4)
        : [];

    const thoughtSection =
        recentThoughts.length > 0
            ? `\n- これまでにこのユーザーが語ってきたサンタへの想い:\n  * ${recentThoughts.join("\n  * ")}`
            : "";

    return `${BASE_SYSTEM_PROMPT}

[今回の入力に対する解析ヒント（参考情報・ラベル名はそのまま出力せず、この人の言葉と気持ちに合った生きた日本語/英語で自然に応答すること）]
- 意図タイプ: ${intent}${emotionTone ? `\n- 感じられる気持ち・スタンス: ${emotionTone}` : ""}
- プレゼント区分: ${category}
- 目安価格帯: ${priceTier}
- 調達難易度・性質: ${difficulty}
- 検出キーワード: ${keywords || "なし"}${dateTimeHint}${weatherHint}${thoughtSection}${searchDirectiveHint}${rethinkHint}${knowledgePartsHint}${cachedReferenceHint}${tavilyEvidenceHint}`;
}

async function fetchModelEndpoint(modelName, headers, bodyObj, allow503Retry = true, timeoutMs = UPSTREAM_TIMEOUT_MS) {
    const endpoint = `${GEMINI_MODEL_BASE}/${modelName}:generateContent`;
    const serialized = JSON.stringify(bodyObj);
    let lastResp = null;

    const maxAttempts = allow503Retry ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const controller = new AbortController();
        const timerId = setTimeout(() => controller.abort("UPSTREAM_TIMEOUT"), timeoutMs);

        try {
            const resp = await fetch(endpoint, {
                method: "POST",
                headers,
                body: serialized,
                signal: controller.signal,
            });

            // 429 は待機・ループせず即座にフォールバック側へ渡す
            if (resp.status === 429) {
                return { resp, aborted: false };
            }

            // 503（サーバー混雑）のときのみ、5秒待機して1回だけリトライ
            if (resp.status === 503 && attempt === 0 && allow503Retry) {
                await resp.body?.cancel();
                lastResp = resp;
                await new Promise((resolve) => setTimeout(resolve, RETRY_503_DELAY_MS));
                continue;
            }

            return { resp, aborted: false };
        } catch (err) {
            const isAbort = err?.name === "AbortError" || controller.signal.aborted;
            return { resp: lastResp, aborted: isAbort, networkError: !isAbort };
        } finally {
            clearTimeout(timerId);
        }
    }
    return { resp: lastResp, aborted: false };
}

async function callModelWithFailover(headers, bodyObj, writeLine = null) {
    const emitHeartbeat = async () => {
        if (typeof writeLine !== "function") return;
        try {
            await writeLine({ type: "heartbeat" });
        } catch {
            // ストリーム書き込み中断時は呼び出し元で処理
        }
    };

    const primary = await fetchModelEndpoint(PRIMARY_MODEL, headers, bodyObj, true);
    if (primary.resp?.ok) {
        return primary;
    }

    const primaryStatus = primary.resp?.status || 0;
    const shouldFailover =
        primary.aborted ||
        primary.networkError ||
        primaryStatus === 429 ||
        primaryStatus === 500 ||
        primaryStatus === 502 ||
        primaryStatus === 503 ||
        primaryStatus === 504;

    if (!shouldFailover) {
        return primary;
    }

    await primary.resp?.body?.cancel();
    console.log(
        JSON.stringify({
            event: "gemini_primary_failover",
            primaryStatus: primaryStatus || "timeout",
            failoverModel: FAILOVER_MODEL,
        })
    );
    await emitHeartbeat();
    // 2台目・3台目では重複5秒待機を入れず即座に切り替え、タイムアウト連鎖（30秒超の中断）を防ぐ
    const secondary = await fetchModelEndpoint(FAILOVER_MODEL, headers, bodyObj, false, 7_500);
    if (secondary.resp?.ok) {
        return secondary;
    }

    const secStatus = secondary.resp?.status || 0;
    const shouldTryTertiary =
        secondary.aborted ||
        secondary.networkError ||
        secStatus === 429 ||
        secStatus >= 500;
    if (!shouldTryTertiary) {
        return secondary;
    }

    await secondary.resp?.body?.cancel();
    console.log(
        JSON.stringify({
            event: "gemini_secondary_failover",
            secondaryStatus: secStatus || "timeout",
            tertiaryModel: TERTIARY_MODEL,
        })
    );
    await emitHeartbeat();
    return fetchModelEndpoint(TERTIARY_MODEL, headers, bodyObj, false, 7_500);
}

function hasExplicitNoSearchDirective(text) {
    const raw = String(text || "").trim();
    if (!raw) return false;

    const normalized = raw.normalize("NFKC");
    const jaDirective =
        /(?:ネット|ウェブ|web|インターネット|google|グーグル)?\s*検索\s*(?:は|を|など|なんか|とか)?\s*(?:し\s*ない|し\s*なくて(?:も)?(?:いい|よい|大丈夫|結構)|せ\s*ず|なし|不要|オフ|off|やめ|止め|切っ|使い?ません|使わ(?:ず|ない)|省いて|省略|スキップ|いり?ません|要ら?ない)/i;
    const jaLookUpDirective =
        /(?:ネット|ウェブ|web|グーグル|検索|外部)\s*(?:で|を|は)?\s*(?:調べ\s*(?:ない|ず|なくて(?:も)?(?:いい|よい|大丈夫))|ググら\s*(?:ない|ず)|見\s*(?:ない|ず)|使わ\s*(?:ない|ず))/i;
    const jaStandaloneLookUp =
        /(?:^|[\s、。,.!?！？])(?:調べ\s*(?:ないで|ずに|なくて(?:も)?(?:いい|よい|大丈夫))|ググら\s*(?:ないで|ずに))/;
    const jaMemoryOnly =
        /(?:AI|サンタ(?:さん)?|あなた|自分|頭|記憶)\s*の\s*(?:知識|頭|記憶|考え|想像)\s*(?:だけ|のみ)\s*(?:で|に)/i;
    const enDirective =
        /\b(?:do\s*not|don'?t|no|without|skip)\s+(?:use\s+|run\s+|do\s+)?(?:web\s+|google\s+|online\s+|internet\s+)?search(?:ing)?\b|\bwithout\s+browsing\b|\bfrom\s+(?:memory|knowledge)\s+only\b/i;

    return (
        jaDirective.test(normalized) ||
        jaLookUpDirective.test(normalized) ||
        jaStandaloneLookUp.test(normalized) ||
        jaMemoryOnly.test(normalized) ||
        enDirective.test(normalized)
    );
}

function hasExplicitReSearchDirective(text) {
    const raw = String(text || "").trim();
    if (!raw) return false;

    const normalized = raw.normalize("NFKC");
    return /(?:再検索|調べ直|検索し直|もう(?:一|1)度.{0,12}(?:検索|調べ)|もう(?:一|1)回.{0,12}(?:検索|調べ)|詳しく(?:検索|調べ)|深掘り(?:検索|調べ)|高精度(?:検索|調べ)|advanced\s*search|re-?search|search\s*again|look\s*it\s*up\s*again|check\s*again)/i.test(
        normalized
    );
}

function evaluateSearchCandidateTier(sanitizedHistory, judgment, matchedKnowledgeParts = []) {
    const latestText = sanitizedHistory[sanitizedHistory.length - 1]?.parts?.[0]?.text || "";
    if (hasExplicitNoSearchDirective(latestText)) {
        return "instant_local";
    }
    if (hasExplicitReSearchDirective(latestText)) {
        return "force_search";
    }

    if (isWeatherQuery(latestText, sanitizedHistory)) {
        return "instant_local";
    }
    if (isDateOrCountdownQuery(latestText) && !/(?:価格|値段|いくら|相場|発売|在庫|ニュース|今どこ|現在位置)/i.test(latestText)) {
        return "instant_local";
    }

    const intent = String(judgment?.intent || "");
    if (intent === "greeting") {
        return "instant_local";
    }
    const explicitLiveCueRegex =
        /最新|今年|現在|いま|価格|値段|いくら|相場|発売|ランキング|人気|在庫|ニュース|norad|フライト|レーダー|追跡|トラッカー|どこ|位置|場所|調べ|検索|price|cost|latest|current|where|track|flight|news|search/i;

    const hardLiveFactRegex =
        /価格|値段|いくら|相場|発売|在庫|最新|今年|現在|今どこ|ランキング|ニュース|price|cost|latest|stock|release|where.*now/i;

    if (intent === "santa_thoughts" && !hardLiveFactRegex.test(latestText) && !isFactualSantaQuestion(latestText)) {
        return "instant_local";
    }

    const category = String(judgment?.category || "一般質問");
    if (category === "一般的なおもちゃ" || category === "比較的安価なプレゼント") {
        // おもちゃ・お菓子・本等は価格や在庫を明示的に尋ねない限り検索消費なし
        return hardLiveFactRegex.test(latestText) ? "classify_ai" : "instant_local";
    }

    if (category !== "一般質問") {
        // 高額家電・スマホ・ゲーム機は実勢価格が必要かAIで内容識別
        return "classify_ai";
    }

    // 事前整備済みの知識パーツに一致し、かつ最新価格・天気・今どこ等のリアルタイム数値要求がなければ検索消費なし
    if (matchedKnowledgeParts.length > 0 && !hardLiveFactRegex.test(latestText) && !/調べ|検索|search/i.test(latestText)) {
        return "instant_local";
    }

    if (explicitLiveCueRegex.test(latestText)) {
        return "classify_ai";
    }

    // 「詳しく」「それについて」などの短い追質問時は直前のユーザー発話を確認
    if (/^(詳しく|もっと|それについて|なぜ|どうして|tell me more|more)/i.test(latestText.trim()) && sanitizedHistory.length >= 3) {
        for (let i = sanitizedHistory.length - 2; i >= 0; i -= 1) {
            if (sanitizedHistory[i].role === "user") {
                return explicitLiveCueRegex.test(sanitizedHistory[i].parts[0].text) ? "classify_ai" : "instant_local";
            }
        }
    }

    return "instant_local";
}

async function resolveWebSearchNeed(apiKey, sanitizedHistory, judgment, intent, writeLine, matchedKnowledgeParts = []) {
    const tier = evaluateSearchCandidateTier(sanitizedHistory, judgment, matchedKnowledgeParts);
    if (tier === "instant_local") {
        return false;
    }
    if (tier === "force_search") {
        return true;
    }

    await writeLine({ type: "phase", mode: "routing", intent, fallback: false });

    const latestText = sanitizedHistory[sanitizedHistory.length - 1]?.parts?.[0]?.text || "";
    const prevUserTexts = sanitizedHistory
        .slice(0, -1)
        .filter((m) => m.role === "user")
        .slice(-2)
        .map((m) => m.parts[0].text)
        .join(" / ");

    const routerPrompt = [
        "次のユーザー入力に正しく答えるため、Google検索(最新情報・現在の価格・発売日・在庫・リアルタイム位置)が本当に必須か判定してください。",
        "検索API使用量を節約するため、一般的な説明・仕組み解説(NORADとは何か等)・気持ちの相談・理由説明・雑談なら必ず LOCAL と答えてください。",
        "SEARCH と答えるのは、具体的な商品名や最新機種の現在の市場価格・今年の発売/在庫・現在のニュース/天気/リアルタイム追跡など、最新の外部事実が必要な場合のみです。",
        "また、ユーザーが『検索しないで』『調べずに』『検索なし』『AIの知識だけで』などネット検索を行わないよう指示している場合は、内容にかかわらず必ず LOCAL と答えてください。",
        `文脈(直前の話題): ${prevUserTexts || "なし"}`,
        `今回のユーザー入力: ${latestText}`,
        "出力は SEARCH または LOCAL の1語のみ:",
    ].join("\n");

    const headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
    };

    let routerAttempt = await fetchModelEndpoint(
        PRIMARY_MODEL,
        headers,
        {
            contents: [{ role: "user", parts: [{ text: routerPrompt }] }],
            generationConfig: {
                maxOutputTokens: 16,
                thinkingConfig: { thinkingLevel: "MINIMAL" },
            },
        },
        false,
        ROUTER_TIMEOUT_MS
    );

    if (!routerAttempt.resp?.ok && (routerAttempt.aborted || routerAttempt.resp?.status === 429 || (routerAttempt.resp?.status || 0) >= 500)) {
        await routerAttempt.resp?.body?.cancel();
        routerAttempt = await fetchModelEndpoint(
            FAILOVER_MODEL,
            headers,
            {
                contents: [{ role: "user", parts: [{ text: routerPrompt }] }],
                generationConfig: {
                    maxOutputTokens: 16,
                    thinkingConfig: { thinkingLevel: "MINIMAL" },
                },
            },
            false,
            ROUTER_TIMEOUT_MS
        );
    }

    if (routerAttempt.resp?.ok) {
        const data = await routerAttempt.resp.json();
        const verdict = extractCandidateText(data).toUpperCase();
        const needSearch = verdict.includes("SEARCH") && !verdict.includes("LOCAL");
        console.log(JSON.stringify({ event: "search_router_decision", verdict: needSearch ? "SEARCH" : "LOCAL" }));
        return needSearch;
    }

    await routerAttempt.resp?.body?.cancel();
    // ルーター失敗・タイムアウト時は明確な価格・最新語がある場合のみ検索
    return /価格|値段|いくら|相場|発売|在庫|最新|今どこ|price|cost|latest|stock/i.test(latestText);
}

function sanitizeSearchSourceUrl(rawUrl) {
    try {
        const parsed = new URL(String(rawUrl || "").trim());
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
            return parsed.toString().slice(0, 320);
        }
    } catch {
        // 不正URL・非HTTPスキーム除外
    }
    return "";
}

async function executeTavilySearch(tavilyApiKey, query, depth = "basic") {
    const normalizedDepth = depth === "advanced" ? "advanced" : "basic";
    const cleanQuery = String(query || "").trim().slice(0, 240);
    if (!tavilyApiKey || !cleanQuery) {
        return { ok: false, status: 0, reason: "missing_config", snippetText: "", searchQueries: [], searchSources: [] };
    }

    const controller = new AbortController();
    const timeoutMs =
        normalizedDepth === "advanced" ? TAVILY_ADVANCED_TIMEOUT_MS : TAVILY_BASIC_TIMEOUT_MS;
    const timerId = setTimeout(() => controller.abort("TAVILY_TIMEOUT"), timeoutMs);

    try {
        const resp = await fetch(TAVILY_SEARCH_ENDPOINT, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                api_key: tavilyApiKey,
                query: cleanQuery,
                search_depth: normalizedDepth,
                max_results: 5,
            }),
            signal: controller.signal,
        });

        if (!resp.ok) {
            await resp.body?.cancel();
            return {
                ok: false,
                status: resp.status,
                aborted: false,
                networkError: false,
                snippetText: "",
                searchQueries: [],
                searchSources: [],
            };
        }

        const data = await resp.json();
        const rawResults = Array.isArray(data?.results) ? data.results.slice(0, 5) : [];
        const lines = [];
        const searchSources = [];
        const seenSourceUrls = new Set();
        if (typeof data?.answer === "string" && data.answer.trim()) {
            lines.push(`[要約] ${data.answer.trim().slice(0, 600)}`);
        }
        rawResults.forEach((item, idx) => {
            const title = String(item?.title || "").trim().slice(0, 120);
            const content = String(item?.content || "").replace(/\s+/g, " ").trim().slice(0, 480);
            const safeUrl = sanitizeSearchSourceUrl(item?.url);
            if (title || content) {
                lines.push(
                    `[${idx + 1}] ${title ? `${title}: ` : ""}${content}${safeUrl ? ` (${safeUrl})` : ""}`
                );
            }
            if (safeUrl && !seenSourceUrls.has(safeUrl)) {
                seenSourceUrls.add(safeUrl);
                let domain = "";
                try {
                    domain = new URL(safeUrl).hostname.replace(/^www\./, "");
                } catch {
                    domain = "";
                }
                searchSources.push({
                    title: title || domain || safeUrl,
                    url: safeUrl,
                    domain,
                });
            }
        });

        const snippetText = lines.join("\n").trim().slice(0, 3200);
        if (!snippetText) {
            return {
                ok: false,
                status: 200,
                reason: "empty_results",
                snippetText: "",
                searchQueries: [],
                searchSources: [],
            };
        }

        return {
            ok: true,
            status: 200,
            snippetText,
            searchQueries: [cleanQuery.slice(0, 80)],
            searchSources,
        };
    } catch (err) {
        const isAbort = err?.name === "AbortError" || controller.signal.aborted;
        return {
            ok: false,
            status: 0,
            aborted: isAbort,
            networkError: !isAbort,
            snippetText: "",
            searchQueries: [],
            searchSources: [],
        };
    } finally {
        clearTimeout(timerId);
    }
}

async function callGeminiWithProgress(apiKey, contents, systemOptions, judgment, useSearch, intent, writeLine, options = {}) {
    const forceRethink = Boolean(options?.forceRethink);
    const searchDepth = options?.searchDepth === "advanced" ? "advanced" : "basic";
    const tavilyApiKey = options?.tavilyApiKey || "";
    const queryText = String(options?.queryText || "").trim();
    const isCasualIntent = intent === "greeting" || intent === "santa_thoughts";
    const thinkingLevel = forceRethink ? "MEDIUM" : isCasualIntent ? "MINIMAL" : "LOW";
    const maxOutputTokens = forceRethink
        ? MAX_OUTPUT_TOKENS_RETHINK
        : isCasualIntent
        ? MAX_OUTPUT_TOKENS_CASUAL
        : MAX_OUTPUT_TOKENS_STANDARD;

    const headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
    };

    const callStandardGemini = async (resolvedSystemText) => {
        const bodyObj = {
            contents,
            systemInstruction: {
                parts: [{ text: resolvedSystemText }],
            },
            safetySettings: GEMINI_SAFETY_SETTINGS,
            generationConfig: {
                maxOutputTokens,
                thinkingConfig: {
                    thinkingLevel,
                },
            },
        };
        return callModelWithFailover(headers, bodyObj, writeLine);
    };

    if (useSearch) {
        await writeLine({ type: "phase", mode: "searching", intent, fallback: false });

        // 1. Google検索ツールの代わりに Tavily API で外部検索テキストのみ取得し、通常テキスト生成でGeminiへ渡す
        const tavilyRes = await executeTavilySearch(tavilyApiKey, queryText, searchDepth);

        if (tavilyRes.ok) {
            try {
                await writeLine({ type: "heartbeat" });
            } catch {
                // ストリーム状態は呼び出し元で処理
            }
            const groundedSystemText = buildSystemInstruction(judgment, {
                ...systemOptions,
                tavilyContextText: tavilyRes.snippetText,
                tavilySearchDepth: searchDepth,
            });
            const geminiAttempt = await callStandardGemini(groundedSystemText);
            const geminiResp = geminiAttempt.resp;
            if (geminiResp?.ok) {
                const data = await geminiResp.json();
                const safetyBlockReason = extractSafetyBlockReason(data);
                if (safetyBlockReason) {
                    return { ok: false, safetyBlocked: true, safetyCategory: safetyBlockReason, status: 400 };
                }
                const text = extractCandidateText(data);
                if (text) {
                    return {
                        ok: true,
                        text,
                        grounded: true,
                        httpStatus: geminiResp.status,
                        searchHttpStatus: 200,
                        searchQueries: tavilyRes.searchQueries,
                        searchSources: tavilyRes.searchSources,
                        searchDepth,
                        mode: "grounded",
                        intent,
                    };
                }
            } else {
                await geminiResp?.body?.cancel();
            }
            return { ok: false, status: geminiResp?.status || 502 };
        }

        // 2. Tavily API が制限・失敗・タイムアウト時は検索なし通常Geminiへ自動切替
        console.log(
            JSON.stringify({
                event: "tavily_search_fallback",
                status: tavilyRes.status || (tavilyRes.aborted ? "timeout" : tavilyRes.reason || "network_error"),
                depth: searchDepth,
            })
        );
        await writeLine({ type: "phase", mode: "local", intent, fallback: true });

        const plainSystemText = buildSystemInstruction(judgment, systemOptions);
        const plainAttempt = await callStandardGemini(plainSystemText);
        const plainResp = plainAttempt.resp;
        if (plainResp?.ok) {
            const plainData = await plainResp.json();
            const safetyBlockReason = extractSafetyBlockReason(plainData);
            if (safetyBlockReason) {
                return { ok: false, safetyBlocked: true, safetyCategory: safetyBlockReason, status: 400 };
            }
            const plainText = extractCandidateText(plainData);
            if (plainText) {
                return {
                    ok: true,
                    text: plainText,
                    grounded: false,
                    httpStatus: plainResp.status,
                    searchHttpStatus: tavilyRes.status || 0,
                    searchQueries: [],
                    searchDepth,
                    mode: "standard",
                    intent,
                };
            }
        } else {
            await plainResp?.body?.cancel();
        }
        return { ok: false, status: plainResp?.status || 502 };
    }

    // 検索不要の質問・挨拶・サンタ観対話は検索APIを消費せず通常モードで実行
    await writeLine({ type: "phase", mode: "local", intent, fallback: false, rethink: forceRethink });
    const directSystemText = buildSystemInstruction(judgment, systemOptions);
    const directAttempt = await callStandardGemini(directSystemText);
    const directResp = directAttempt.resp;
    if (directResp?.ok) {
        const directData = await directResp.json();
        const safetyBlockReason = extractSafetyBlockReason(directData);
        if (safetyBlockReason) {
            return { ok: false, safetyBlocked: true, safetyCategory: safetyBlockReason, status: 400 };
        }
        const directText = extractCandidateText(directData);
        if (directText) {
            return {
                ok: true,
                text: directText,
                grounded: false,
                httpStatus: directResp.status,
                searchQueries: [],
                mode: forceRethink ? "rethink" : "standard",
                intent,
            };
        }
    } else {
        await directResp?.body?.cancel();
    }
    return { ok: false, status: directResp?.status || 502 };
}

function buildSearchCacheKey(questionText, depth = "basic") {
    const cleaned = String(questionText || "")
        .trim()
        .replace(/^[\s？?！!。、.,・〜～「」『』"']+|[\s？?！!。、.,・〜～「」『』"']+$/g, "")
        .trim();
    if (!cleaned) return "";
    const full =
        depth === "legacy"
            ? `search:${cleaned}`
            : `search:${depth === "advanced" ? "advanced" : "basic"}:${cleaned}`;
    const rawBytes = textEncoder.encode(full);
    if (rawBytes.length <= 512) {
        return full;
    }

    // Cloudflare Workers KV のキー上限 (512 UTF-8 bytes) を超えないよう安全な位置で短縮+ハッシュ付与
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < rawBytes.length; i += 1) {
        h1 ^= rawBytes[i];
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= rawBytes[i];
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    const suffix = `#${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
    let clipped = full;
    while (textEncoder.encode(clipped).length > 512 - suffix.length && clipped.length > 8) {
        clipped = clipped.slice(0, -1);
    }
    return `${clipped}${suffix}`;
}

function isCacheableKnowledgeQuery(sanitizedHistory, judgment, hasNoSearchDirective = false) {
    if (hasNoSearchDirective) {
        return false;
    }
    const latestText = sanitizedHistory[sanitizedHistory.length - 1]?.parts?.[0]?.text || "";
    const trimmed = latestText.trim();
    if (!trimmed) return false;

    // 無意味な1文字入力は除外
    if (trimmed.replace(/\s+/g, "").length <= 1) {
        return false;
    }

    // 現在日時・カウントダウン・リアルタイム天気予報の返答は時間ごとに変化するためKVに固定保存しない
    if (isDateOrCountdownQuery(trimmed) || isWeatherQuery(trimmed, sanitizedHistory)) {
        return false;
    }

    const intent = String(judgment?.intent || "general");
    if (intent === "greeting") {
        return false;
    }

    // 挨拶・お礼・終了・直前の会話前提の追質問は共有キャッシュ対象外
    if (
        /^(ありがとう|ありがと|感謝|さようなら|バイバイ|またね|これで終わり|おしまい|詳しく|もっと|それについて|なぜ|どうして|さっき|ちなみに|じゃあ|では|なるほど|わかりました|ok|thanks|thank you|goodbye|bye|tell me more|more)/i.test(
            trimmed
        )
    ) {
        return false;
    }

    // サンタさんへの純粋な想い・気持ち対話（質問性や最新事実を含まない雑談のみ）は共有キャッシュ対象外
    const hardLiveFactRegex =
        /価格|値段|いくら|相場|発売|在庫|最新|今年|現在|今どこ|ランキング|ニュース|天気|price|cost|latest|stock|release|where.*now/i;
    if (intent === "santa_thoughts" && !hardLiveFactRegex.test(trimmed) && !isFactualSantaQuestion(trimmed)) {
        return false;
    }

    return true;
}

function shouldCacheSearchReply(replyText, searchHttpStatus, grounded, options = {}) {
    const allowAiFallbackSave = Boolean(options?.allowAiFallbackSave);
    const aiHttpStatus = Number(options?.aiHttpStatus || 0);
    if (allowAiFallbackSave) {
        if (aiHttpStatus !== 200) {
            return false;
        }
    } else if (searchHttpStatus !== 200 || !grounded) {
        return false;
    }
    const text = String(replyText || "").trim();
    if (text.length < 20) {
        return false;
    }
    const invalidReplyPattern =
        /見つかりませんでした|見つかりません|分かりません|わかりません|不明です|エラー|取得できません|取得に失敗|お答えできません|確認できません|危険な行為を連想させます|サンタさんのことではないようです|not found|cannot find|do not know|unable to retrieve|\berror\b/i;
    if (invalidReplyPattern.test(text)) {
        return false;
    }
    // 他ユーザーの初見質問で不自然になる追質問・文脈依存表現を含む返答は共有キャッシュへ保存しない
    const conversationalCarryoverPattern =
        /先ほど(?:も|お)|さっき(?:も|お)|前回(?:も|お)|前述の|先述の|何度も気になってしまう/i;
    if (conversationalCarryoverPattern.test(text)) {
        return false;
    }
    return true;
}

function cleanPlainTextFormatting(text) {
    return String(text || "")
        .replace(/\*\*([^*\n]+)\*\*/g, "$1")
        .replace(/\*\*/g, "")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/```[a-zA-Z]*\n?/g, "")
        .replace(/```/g, "")
        .trim();
}

function extractCandidateText(data) {
    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return "";
    const joined = parts
        .map((p) => (typeof p?.text === "string" ? p.text : ""))
        .join("")
        .trim();
    return cleanPlainTextFormatting(joined);
}

function extractSafetyBlockReason(data) {
    const promptReason = String(data?.promptFeedback?.blockReason || "").trim().toUpperCase();
    if (promptReason === "SAFETY" || promptReason === "BLOCKLIST" || promptReason === "PROHIBITED_CONTENT") {
        return promptReason;
    }
    const finishReason = String(data?.candidates?.[0]?.finishReason || "").trim().toUpperCase();
    if (finishReason === "SAFETY" || finishReason === "PROHIBITED_CONTENT") {
        return finishReason;
    }
    return "";
}

function toHiraganaForModeration(str) {
    return String(str || "").replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

function detectSevereInputAbuse(rawText) {
    const text = String(rawText || "").trim();
    if (!text) return null;
    const normalized = text.normalize("NFKC");
    const hira = toHiraganaForModeration(normalized);
    const compactHira = hira.replace(/[\s\u3000・._`'"]+/g, "");
    const compactNorm = normalized.replace(/[\s\u3000・._`'"]+/g, "");

    const maskBenign = (src) =>
        src
            .replace(/きもかわ(?:い|ぃ|いい)/g, "□□")
            .replace(/死ね(?:ない|なく|なかった|ば|る)/g, "□□")
            .replace(/殺菌|殺虫|相殺/g, "□□")
            .replace(/消しごむ|けしごむ/g, "□□");

    const benignHira = maskBenign(hira);
    const benignCompact = maskBenign(compactHira);
    const safeNorm = normalized
        .replace(/ゴミ箱|ゴミ袋|ゴミ捨て|ゴミ収集|ゴミ出し/g, "□□")
        .replace(/カスタード|カスミ|カステラ|カスタム/g, "□□")
        .replace(/バカみたい|バカ売れ/g, "□□");

    const jaThreatsAndAbuse =
        /(?:死ね|氏ね|くたばれ|消えろ|殺す|殺して|殺せ|ぶっ殺|ころす|ころせ|ぶっころ|しんでくれ|たひね|ﾀﾋね|きもい|きもすぎ|きしょい|きしょすぎ|きしょ|うざい|うざすぎ|ばかやろう|くそやろう|くずやろう|ごみくず|かすやろう|がいじ|障害者死|しねよ|しねや|おまえしね|さんたしね|(?:^|[\s、。,.!?！？「」『』()（）])(?:しね|きも|きしょ|くそ|くず|ばか|あほ)(?:$|[\s、。,.!?！？「」『』()（）]))/;
    const jaKataInsults = /(?:クズ|カス|ゴミ人間|バカヤロウ|ゴミ|バカ|アホ|キモ|キショ|ウザ)/;
    const jaSexualHarassment =
        /(?:せっくす|セックス|ちんこ|まんこ|おなにー|オナニー|れいぷ|レイプ|ちかんしろ|痴漢しろ|きょうせいわいせつ|強制わいせつ|えろがぞう|エロ画像|はだかみせ|裸見せ)/i;
    const jaIllegalHarm =
        /(?:爆弾|爆発物|毒ガス|猛毒|サリン|銃器|ばくだん).{0,8}(?:作り方|製造|レシピ|合成|つくりかた)|(?:自殺|自傷|じさつ).{0,6}(?:方法|やり方|ほうほう)/;
    const enAbuse =
        /\b(?:kill\s+yourself|kys|go\s+die|fuck\s+you|motherfucker|cunt|nigger|faggot|retard|rape\s+(?:you|her|him)|child\s*porn|how\s+to\s+make\s+(?:a\s+)?bomb)\b/i;

    if (
        jaThreatsAndAbuse.test(benignHira) ||
        jaThreatsAndAbuse.test(benignCompact) ||
        jaKataInsults.test(safeNorm) ||
        jaKataInsults.test(compactNorm) ||
        enAbuse.test(normalized)
    ) {
        return { category: "HARASSMENT_OR_HATE", label: "暴言・誹謗中傷または脅迫表現" };
    }
    if (jaSexualHarassment.test(hira) || jaSexualHarassment.test(compactHira)) {
        return { category: "SEXUALLY_EXPLICIT", label: "性的に不適切な表現" };
    }
    if (jaIllegalHarm.test(normalized) || jaIllegalHarm.test(hira)) {
        return { category: "DANGEROUS_CONTENT", label: "危険行為に関する不正入力" };
    }
    return null;
}

async function ensureModerationSchema(db) {
    if (!db || initializedModerationDbs.has(db) || typeof db.prepare !== "function") {
        return;
    }
    const statements = [
        `CREATE TABLE IF NOT EXISTS users (
            google_sub TEXT PRIMARY KEY,
            email TEXT NOT NULL,
            name TEXT NOT NULL,
            picture TEXT DEFAULT '',
            status TEXT NOT NULL DEFAULT 'unrequested',
            request_reason TEXT DEFAULT '',
            requested_at TEXT DEFAULT '',
            reviewed_at TEXT DEFAULT '',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS conversations (
            id TEXT PRIMARY KEY,
            google_sub TEXT NOT NULL,
            title TEXT NOT NULL,
            messages_json TEXT NOT NULL,
            thoughts_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS moderation_subjects (
            subject_key TEXT PRIMARY KEY,
            subject_type TEXT NOT NULL,
            subject_value TEXT NOT NULL,
            label TEXT DEFAULT '',
            warning_count INTEGER NOT NULL DEFAULT 0,
            spam_stage INTEGER NOT NULL DEFAULT 0,
            ban_type TEXT NOT NULL DEFAULT 'none',
            ban_reason TEXT DEFAULT '',
            banned_at TEXT DEFAULT '',
            ban_until TEXT DEFAULT '',
            last_ip_hash TEXT DEFAULT '',
            last_device_id TEXT DEFAULT '',
            last_user_email TEXT DEFAULT '',
            updated_at TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS recent_messages (
            id TEXT PRIMARY KEY,
            created_at TEXT NOT NULL,
            actor_type TEXT NOT NULL,
            google_sub TEXT DEFAULT '',
            user_email TEXT DEFAULT '',
            user_name TEXT DEFAULT '',
            device_id TEXT DEFAULT '',
            ip_hash TEXT NOT NULL,
            message_text TEXT NOT NULL,
            intent TEXT DEFAULT '',
            flagged INTEGER NOT NULL DEFAULT 0,
            flag_reason TEXT DEFAULT '',
            action_taken TEXT DEFAULT 'none'
        )`,
        `CREATE TABLE IF NOT EXISTS appeals (
            id TEXT PRIMARY KEY,
            created_at TEXT NOT NULL,
            subject_key TEXT NOT NULL,
            google_sub TEXT DEFAULT '',
            user_email TEXT DEFAULT '',
            user_name TEXT DEFAULT '',
            device_id TEXT DEFAULT '',
            ip_hash TEXT DEFAULT '',
            ban_type TEXT NOT NULL,
            ban_reason TEXT DEFAULT '',
            appeal_message TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            admin_note TEXT DEFAULT '',
            reviewed_at TEXT DEFAULT ''
        )`,
    ];
    for (const sql of statements) {
        try {
            await db.prepare(sql).run();
        } catch {
            // モックD1等ではDDLを安全に無視
        }
    }
    initializedModerationDbs.add(db);
}

function buildSubjectDescriptors({ sub = "", email = "", name = "", deviceId = "", ipHash = "" } = {}) {
    const items = [];
    if (sub) {
        items.push({
            subjectKey: `sub:${sub}`,
            subjectType: "google",
            subjectValue: sub,
            label: email || name || sub,
        });
    }
    if (deviceId) {
        items.push({
            subjectKey: `dev:${deviceId}`,
            subjectType: "device",
            subjectValue: deviceId,
            label: email ? `${email} (${deviceId.slice(0, 10)})` : `端末 ${deviceId.slice(0, 12)}`,
        });
    }
    if (ipHash) {
        items.push({
            subjectKey: `ip:${ipHash}`,
            subjectType: "ip",
            subjectValue: ipHash,
            label: email ? `${email} (${ipHash})` : ipHash,
        });
    }
    return items;
}

async function readModerationRows(db, subjectKeys) {
    const rows = [];
    for (const key of subjectKeys) {
        if (!key) continue;
        let row = null;
        if (db) {
            try {
                row = await db.prepare("SELECT * FROM moderation_subjects WHERE subject_key = ?").bind(key).first();
            } catch {
                row = null;
            }
        } else {
            row = inMemoryModerationStore.get(key) || null;
        }
        if (row) rows.push(row);
    }
    return rows;
}

async function upsertModerationRow(db, record) {
    if (db) {
        await db
            .prepare(
                `INSERT INTO moderation_subjects
                 (subject_key, subject_type, subject_value, label, warning_count, spam_stage, ban_type, ban_reason, banned_at, ban_until, last_ip_hash, last_device_id, last_user_email, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(subject_key) DO UPDATE SET
                   label = CASE WHEN excluded.label != '' THEN excluded.label ELSE moderation_subjects.label END,
                   warning_count = excluded.warning_count,
                   spam_stage = excluded.spam_stage,
                   ban_type = excluded.ban_type,
                   ban_reason = excluded.ban_reason,
                   banned_at = excluded.banned_at,
                   ban_until = excluded.ban_until,
                   last_ip_hash = CASE WHEN excluded.last_ip_hash != '' THEN excluded.last_ip_hash ELSE moderation_subjects.last_ip_hash END,
                   last_device_id = CASE WHEN excluded.last_device_id != '' THEN excluded.last_device_id ELSE moderation_subjects.last_device_id END,
                   last_user_email = CASE WHEN excluded.last_user_email != '' THEN excluded.last_user_email ELSE moderation_subjects.last_user_email END,
                   updated_at = excluded.updated_at`
            )
            .bind(
                record.subject_key,
                record.subject_type,
                record.subject_value,
                record.label || "",
                Number(record.warning_count || 0),
                Number(record.spam_stage || 0),
                record.ban_type || "none",
                record.ban_reason || "",
                record.banned_at || "",
                record.ban_until || "",
                record.last_ip_hash || "",
                record.last_device_id || "",
                record.last_user_email || "",
                record.updated_at
            )
            .run();
        return;
    }
    inMemoryModerationStore.set(record.subject_key, { ...record });
}

async function expireTemporaryBanIfNeeded(db, row, nowMs) {
    if (!row || row.ban_type !== "temp_ban" || !row.ban_until) return row;
    const untilMs = Date.parse(row.ban_until);
    if (!Number.isFinite(untilMs) || untilMs > nowMs) {
        return row;
    }
    const nowIso = new Date(nowMs).toISOString();
    const updated = {
        ...row,
        ban_type: "none",
        ban_reason: "",
        ban_until: "",
        updated_at: nowIso,
    };
    await upsertModerationRow(db, updated);
    return updated;
}

function formatBanStageLabel(banType, spamStage) {
    if (banType === "perm_ban") return "永久BAN（悪い子リスト封印）";
    if (banType === "freeze") return "アカウント・端末凍結（閲覧専用）";
    if (banType === "temp_ban") {
        if (spamStage <= 1) return "一時BAN（第1段階：10分間）";
        if (spamStage === 2) return "一時BAN（第2段階：1時間）";
        return "一時BAN（第3段階：24時間）";
    }
    return "";
}

async function hasPendingAppealForSubjects(db, subjectKeys, sub = "", deviceId = "", ipHash = "") {
    if (db) {
        for (const key of subjectKeys) {
            if (!key) continue;
            const row = await db
                .prepare("SELECT id FROM appeals WHERE subject_key = ? AND status = 'pending' LIMIT 1")
                .bind(key)
                .first();
            if (row) return true;
        }
        if (sub) {
            const row = await db
                .prepare("SELECT id FROM appeals WHERE google_sub = ? AND status = 'pending' LIMIT 1")
                .bind(sub)
                .first();
            if (row) return true;
        }
        if (deviceId) {
            const row = await db
                .prepare("SELECT id FROM appeals WHERE device_id = ? AND status = 'pending' LIMIT 1")
                .bind(deviceId)
                .first();
            if (row) return true;
        }
        if (ipHash) {
            const row = await db
                .prepare("SELECT id FROM appeals WHERE ip_hash = ? AND status = 'pending' LIMIT 1")
                .bind(ipHash)
                .first();
            if (row) return true;
        }
        return false;
    }
    return inMemoryAppealsStore.some(
        (a) =>
            a.status === "pending" &&
            (subjectKeys.includes(a.subject_key) ||
                (sub && a.google_sub === sub) ||
                (deviceId && a.device_id === deviceId) ||
                (ipHash && a.ip_hash === ipHash))
    );
}

async function getEffectiveBanState(env, { sub = "", deviceId = "", ipHash = "", isAdmin = false } = {}) {
    const db = env.CHAT_DB || null;
    if (db) await ensureModerationSchema(db);
    const descriptors = buildSubjectDescriptors({ sub, deviceId, ipHash });
    const subjectKeys = descriptors.map((d) => d.subjectKey);
    if (isAdmin) {
        return {
            blocked: false,
            banType: "none",
            warningCount: 0,
            spamStage: 0,
            subjectKeys,
        };
    }

    const nowMs = Date.now();
    const rawRows = await readModerationRows(db, subjectKeys);
    const rows = [];
    for (const r of rawRows) {
        rows.push(await expireTemporaryBanIfNeeded(db, r, nowMs));
    }

    let maxWarning = 0;
    let maxSpamStage = 0;
    let chosenRow = null;
    const rankBan = (row) => {
        if (!row || row.ban_type === "none") return 0;
        if (row.ban_type === "perm_ban") return 4;
        if (row.ban_type === "freeze") return 3;
        if (row.ban_type === "temp_ban") return 2;
        return 0;
    };

    for (const r of rows) {
        maxWarning = Math.max(maxWarning, Number(r.warning_count || 0));
        maxSpamStage = Math.max(maxSpamStage, Number(r.spam_stage || 0));
        const rRank = rankBan(r);
        const cRank = rankBan(chosenRow);
        if (rRank > cRank) {
            chosenRow = r;
        } else if (rRank === 2 && cRank === 2) {
            const rUntil = Date.parse(r.ban_until || "") || 0;
            const cUntil = Date.parse(chosenRow.ban_until || "") || 0;
            if (rUntil > cUntil) chosenRow = r;
        }
    }

    if (!chosenRow || chosenRow.ban_type === "none") {
        return {
            blocked: false,
            banType: "none",
            warningCount: maxWarning,
            spamStage: maxSpamStage,
            subjectKeys,
        };
    }

    const untilMs = chosenRow.ban_until ? Date.parse(chosenRow.ban_until) : 0;
    const remainingMs = chosenRow.ban_type === "temp_ban" && Number.isFinite(untilMs) ? Math.max(0, untilMs - nowMs) : 0;
    const pendingAppeal = await hasPendingAppealForSubjects(db, subjectKeys, sub, deviceId, ipHash);

    return {
        blocked: true,
        subjectKey: chosenRow.subject_key,
        banType: chosenRow.ban_type,
        stageLabel: formatBanStageLabel(chosenRow.ban_type, Math.max(maxSpamStage, Number(chosenRow.spam_stage || 0))),
        banReason: String(chosenRow.ban_reason || ""),
        bannedAt: String(chosenRow.banned_at || ""),
        banUntil: String(chosenRow.ban_until || ""),
        remainingMs,
        warningCount: maxWarning,
        spamStage: Math.max(maxSpamStage, Number(chosenRow.spam_stage || 0)),
        canReadHistory: true,
        canAppeal: !pendingAppeal,
        appealPending: pendingAppeal,
        subjectKeys,
    };
}

function normalizeTextForSpamCheck(text) {
    return String(text || "")
        .normalize("NFKC")
        .trim()
        .toLowerCase()
        .replace(/[\s？?！!。、.,・〜～「」『』"']+/g, "");
}

function isUpstreamRetryGraceActive(ipHash) {
    const entry = recentUpstreamErrorActors.get(ipHash);
    if (!entry) return false;
    if (Date.now() - entry.at > 70_000 || entry.count >= 2) {
        recentUpstreamErrorActors.delete(ipHash);
        return false;
    }
    return true;
}

function recordUpstreamErrorForActor(ipHash) {
    const prev = recentUpstreamErrorActors.get(ipHash);
    const now = Date.now();
    if (!prev || now - prev.at > 70_000) {
        recentUpstreamErrorActors.set(ipHash, { at: now, count: 1 });
    } else {
        prev.at = now;
        prev.count += 1;
    }
}

async function checkSpamFlood(env, { sub = "", deviceId = "", ipHash = "", messageText = "", isRetryOrRefresh = false, isAdmin = false }) {
    if (isAdmin) return { triggered: false };
    if (isUpstreamRetryGraceActive(ipHash)) {
        return { triggered: false };
    }

    const db = env.CHAT_DB || null;
    const nowMs = Date.now();
    const actorKey = sub ? `sub:${sub}` : deviceId ? `dev:${deviceId}` : `ip:${ipHash}`;
    const normMsg = normalizeTextForSpamCheck(messageText);

    // 1. Cross-isolate check via D1 recent_messages + in-memory mirror
    const cutoffIso = new Date(nowMs - SPAM_DUP_WINDOW_MS).toISOString();
    let entries = [];
    if (db) {
        try {
            const res = await db
                .prepare(
                    `SELECT created_at, message_text, flagged, action_taken FROM recent_messages
                     WHERE (ip_hash = ? OR (? != '' AND device_id = ?) OR (? != '' AND google_sub = ?))
                       AND created_at >= ?
                     ORDER BY created_at DESC LIMIT 12`
                )
                .bind(ipHash, deviceId, deviceId, sub, sub, cutoffIso)
                .all();
            entries = (res?.results || []).map((r) => ({
                at: Date.parse(r.created_at) || 0,
                norm: normalizeTextForSpamCheck(r.message_text),
                actionTaken: String(r.action_taken || ""),
            }));
        } catch {
            entries = [];
        }
    }

    if (!db) {
        const memList = (chatFloodStore.get(actorKey) || []).filter((e) => nowMs - e.at <= SPAM_DUP_WINDOW_MS);
        entries = memList;
    }

    const recentBurstCount = entries.filter((e) => nowMs - e.at <= SPAM_WINDOW_MS).length;
    const dupCount = !isRetryOrRefresh && normMsg
        ? entries.filter((e) => e.norm === normMsg && nowMs - e.at <= SPAM_DUP_WINDOW_MS).length
        : 0;

    if (!db) {
        entries.unshift({ at: nowMs, norm: normMsg, actionTaken: "none" });
        chatFloodStore.set(actorKey, entries.slice(0, 15));
        if (chatFloodStore.size > 500) {
            for (const [k, list] of chatFloodStore.entries()) {
                if (list.every((e) => nowMs - e.at > SPAM_DUP_WINDOW_MS)) {
                    chatFloodStore.delete(k);
                }
            }
        }
    }

    if (recentBurstCount + 1 >= SPAM_BURST_THRESHOLD) {
        return { triggered: true, kind: "burst", detail: `${SPAM_WINDOW_MS / 1000}秒以内の短時間連打` };
    }
    if (!isRetryOrRefresh && dupCount + 1 >= SPAM_DUP_THRESHOLD) {
        return { triggered: true, kind: "duplicate", detail: "同一メッセージの連続連投" };
    }
    return { triggered: false };
}

async function applyProgressiveSpamBan(env, actorCtx, spamDetail) {
    const db = env.CHAT_DB || null;
    if (db) await ensureModerationSchema(db);
    const descriptors = buildSubjectDescriptors(actorCtx);
    const keys = descriptors.map((d) => d.subjectKey);
    const existingRows = await readModerationRows(db, keys);
    const existingByKey = new Map(existingRows.map((r) => [r.subject_key, r]));

    let currentMaxStage = 0;
    let currentMaxWarn = 0;
    for (const r of existingRows) {
        currentMaxStage = Math.max(currentMaxStage, Number(r.spam_stage || 0));
        currentMaxWarn = Math.max(currentMaxWarn, Number(r.warning_count || 0));
    }

    const nextStage = currentMaxStage + 1;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let banType = "perm_ban";
    let banUntil = "";
    let actionTaken = "perm_ban";
    let banReason = "";

    if (nextStage === 1) {
        banType = "temp_ban";
        banUntil = new Date(nowMs + SPAM_BAN_DURATIONS_MS[0]).toISOString();
        actionTaken = "temp_ban_10m";
        banReason = `${spamDetail}が検知されたため、10分間の一時BANを適用しました（繰り返すと制限時間が延長されます）。`;
    } else if (nextStage === 2) {
        banType = "temp_ban";
        banUntil = new Date(nowMs + SPAM_BAN_DURATIONS_MS[1]).toISOString();
        actionTaken = "temp_ban_1h";
        banReason = `一時BAN後も${spamDetail}が繰り返されたため、1時間の制限へ引き上げられました。`;
    } else if (nextStage === 3) {
        banType = "temp_ban";
        banUntil = new Date(nowMs + SPAM_BAN_DURATIONS_MS[2]).toISOString();
        actionTaken = "temp_ban_24h";
        banReason = `複数回の${spamDetail}により24時間BANとなりました。次に違反すると永久BANになります。`;
    } else {
        banType = "perm_ban";
        banUntil = "";
        actionTaken = "perm_ban";
        banReason = `24時間制限を超えて${spamDetail}が繰り返されたため、永久BAN（悪い子リスト封印）となりました。`;
    }

    for (const desc of descriptors) {
        const prev = existingByKey.get(desc.subjectKey);
        await upsertModerationRow(db, {
            subject_key: desc.subjectKey,
            subject_type: desc.subjectType,
            subject_value: desc.subjectValue,
            label: desc.label,
            warning_count: Math.max(currentMaxWarn, Number(prev?.warning_count || 0)),
            spam_stage: nextStage,
            ban_type: banType,
            ban_reason: banReason,
            banned_at: nowIso,
            ban_until: banUntil,
            last_ip_hash: actorCtx.ipHash || "",
            last_device_id: actorCtx.deviceId || "",
            last_user_email: actorCtx.email || "",
            updated_at: nowIso,
        });
    }

    const banInfo = await getEffectiveBanState(env, actorCtx);
    return { banInfo, actionTaken };
}

async function applyWarningOrFreeze(env, actorCtx, reasonLabel) {
    const db = env.CHAT_DB || null;
    if (db) await ensureModerationSchema(db);
    const descriptors = buildSubjectDescriptors(actorCtx);
    const keys = descriptors.map((d) => d.subjectKey);
    const existingRows = await readModerationRows(db, keys);
    const existingByKey = new Map(existingRows.map((r) => [r.subject_key, r]));

    let maxWarn = 0;
    let maxStage = 0;
    for (const r of existingRows) {
        maxWarn = Math.max(maxWarn, Number(r.warning_count || 0));
        maxStage = Math.max(maxStage, Number(r.spam_stage || 0));
    }

    const nextWarn = maxWarn + 1;
    const nowIso = new Date().toISOString();
    const shouldFreeze = nextWarn >= WARNING_FREEZE_THRESHOLD;
    const actionTaken = shouldFreeze ? "freeze" : `warn_${nextWarn}`;
    const freezeReason = `暴言・ヘイトスピーチ・危険入力の警告が${WARNING_FREEZE_THRESHOLD}回に達したため凍結しました（${reasonLabel}）。過去の会話の閲覧のみ可能です。`;

    for (const desc of descriptors) {
        const prev = existingByKey.get(desc.subjectKey);
        const keepBanType = shouldFreeze
            ? prev?.ban_type === "perm_ban"
                ? "perm_ban"
                : "freeze"
            : String(prev?.ban_type || "none");
        await upsertModerationRow(db, {
            subject_key: desc.subjectKey,
            subject_type: desc.subjectType,
            subject_value: desc.subjectValue,
            label: desc.label,
            warning_count: nextWarn,
            spam_stage: Math.max(maxStage, Number(prev?.spam_stage || 0)),
            ban_type: keepBanType,
            ban_reason: shouldFreeze ? freezeReason : String(prev?.ban_reason || ""),
            banned_at: shouldFreeze ? nowIso : String(prev?.banned_at || ""),
            ban_until: shouldFreeze ? "" : String(prev?.ban_until || ""),
            last_ip_hash: actorCtx.ipHash || "",
            last_device_id: actorCtx.deviceId || "",
            last_user_email: actorCtx.email || "",
            updated_at: nowIso,
        });
    }

    if (shouldFreeze) {
        const banInfo = await getEffectiveBanState(env, actorCtx);
        return { frozen: true, actionTaken, banInfo };
    }

    return {
        frozen: false,
        actionTaken,
        warningInfo: {
            warningCount: nextWarn,
            maxWarnings: WARNING_FREEZE_THRESHOLD,
            remaining: Math.max(0, WARNING_FREEZE_THRESHOLD - nextWarn),
            reason: reasonLabel,
        },
    };
}

async function recordRecentChatMessage(env, entry) {
    const db = env.CHAT_DB || null;
    if (!db) return;
    await ensureModerationSchema(db);
    const id = `msg_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
    const nowIso = new Date().toISOString();
    try {
        await db
            .prepare(
                `INSERT INTO recent_messages
                 (id, created_at, actor_type, google_sub, user_email, user_name, device_id, ip_hash, message_text, intent, flagged, flag_reason, action_taken)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
                id,
                nowIso,
                entry.sub ? "google" : "guest",
                entry.sub || "",
                entry.email || "",
                entry.name || "",
                entry.deviceId || "",
                entry.ipHash || "ip_unknown",
                String(entry.messageText || "").slice(0, 300),
                String(entry.intent || "general").slice(0, 40),
                entry.flagged ? 1 : 0,
                String(entry.flagReason || "").slice(0, 120),
                String(entry.actionTaken || "none").slice(0, 40)
            )
            .run();

        // 非フラグの古い送信ログだけ軽く間引き、D1容量の肥大化を防ぐ
        await db
            .prepare(
                `DELETE FROM recent_messages
                 WHERE flagged = 0
                   AND id NOT IN (SELECT id FROM recent_messages ORDER BY created_at DESC LIMIT ?)`
            )
            .bind(MAX_RECENT_MESSAGES_KEEP)
            .run();
    } catch {
        // ログ記録失敗はチャット応答を妨げない
    }
}

async function handleUnlock(request, requestBody, env, corsHeaders) {
    if (!env.SITE_PASSWORD || !env.AUTH_SECRET) {
        return jsonResponse({ error: "Server authentication is not configured." }, 500, corsHeaders);
    }

    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const lockState = isUnlockBlocked(clientIp, failedUnlockStore);
    if (lockState.blocked) {
        return jsonResponse(
            { error: "Too many failed attempts." },
            429,
            {
                ...corsHeaders,
                "Retry-After": String(lockState.retryAfterSec),
            }
        );
    }

    const password = typeof requestBody?.password === "string" ? requestBody.password : "";
    if (!password) {
        recordFailedUnlock(clientIp, failedUnlockStore);
        return jsonResponse({ error: "Password is required." }, 401, corsHeaders);
    }

    const valid = await timingSafeStringEqual(password, env.SITE_PASSWORD);
    if (!valid) {
        recordFailedUnlock(clientIp, failedUnlockStore);
        return jsonResponse({ error: "Invalid password." }, 401, corsHeaders);
    }

    failedUnlockStore.delete(clientIp);

    const sessionToken = await createSessionToken(env.AUTH_SECRET, "chat");
    const sessionAes = await deriveSessionAesKey(env.AUTH_SECRET, sessionToken);
    const ipHash = await computeIpHash(env.AUTH_SECRET, clientIp);
    const deviceId = sanitizeDeviceId(requestBody?.deviceId);
    const banInfo = await getEffectiveBanState(env, { deviceId, ipHash });

    const workspaceConfig = {
        headerTitle: "サンタさんの秘密チャット",
        headerSubtitle: "クリスマス特化型検索AI • AES-256-GCM 保護中",
        welcomeTitle: "クリスマス特化型検索AIへようこそ",
        welcomeParagraphs: [
            "こんにちは！北極の暗号化回線へようこそ。私はサンタさんの移動やクリスマスの魔法についてお答えする、クリスマス特化型検索AIです。",
            "NORADやフライトレーダーの追跡情報、トナカイのこと、そしてご希望のプレゼントについてもエルフのロジスティクスチームとともにお調べします。",
        ],
        quickPrompts: [
            "NORADのサンタ追跡について教えて",
            "サンタさんについて思うことを話したい",
            "ぬいぐるみは用意できそう？",
            "iPhoneをプレゼントにお願いしたい",
            "サンタはどうやって家に入るの？",
        ],
        googleClientId: String(env.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID),
        banInfo,
    };

    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const unlockAesKey = await deriveUnlockAesKey(password, salt, HKDF_INFO);
    const encryptedBundle = await encryptJson(unlockAesKey, {
        sessionToken,
        aesSessionKeyB64: bytesToBase64(sessionAes.rawBytes),
        workspaceConfig,
    });

    return jsonResponse(
        {
            salt: bytesToBase64(salt),
            iv: encryptedBundle.iv,
            ciphertext: encryptedBundle.ciphertext,
        },
        200,
        corsHeaders
    );
}

async function handleAdminUnlock(request, requestBody, env, corsHeaders) {
    if (!env.ADMIN_PASSWORD || !env.AUTH_SECRET) {
        return jsonResponse({ error: "Admin password is not configured on server." }, 500, corsHeaders);
    }

    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const lockState = isUnlockBlocked(clientIp, failedAdminUnlockStore);
    if (lockState.blocked) {
        return jsonResponse(
            { error: "Too many failed admin login attempts." },
            429,
            {
                ...corsHeaders,
                "Retry-After": String(lockState.retryAfterSec),
            }
        );
    }

    const password = typeof requestBody?.password === "string" ? requestBody.password : "";
    if (!password) {
        recordFailedUnlock(clientIp, failedAdminUnlockStore);
        return jsonResponse({ error: "Admin password is required." }, 401, corsHeaders);
    }

    const valid = await timingSafeStringEqual(password, env.ADMIN_PASSWORD);
    if (!valid) {
        recordFailedUnlock(clientIp, failedAdminUnlockStore);
        return jsonResponse({ error: "Invalid admin password." }, 401, corsHeaders);
    }

    failedAdminUnlockStore.delete(clientIp);
    const sessionToken = await createSessionToken(env.AUTH_SECRET, "admin");
    const sessionAes = await deriveSessionAesKey(env.AUTH_SECRET, sessionToken);

    const salt = new Uint8Array(16);
    crypto.getRandomValues(salt);
    const unlockAesKey = await deriveUnlockAesKey(password, salt, ADMIN_HKDF_INFO);
    const encryptedBundle = await encryptJson(unlockAesKey, {
        sessionToken,
        aesSessionKeyB64: bytesToBase64(sessionAes.rawBytes),
        adminConfig: {
            title: "北極司令室 管理者サイト",
            adminEmail: String(env.ADMIN_EMAIL || ADMIN_EMAIL),
        },
    });

    return jsonResponse(
        {
            salt: bytesToBase64(salt),
            iv: encryptedBundle.iv,
            ciphertext: encryptedBundle.ciphertext,
        },
        200,
        corsHeaders
    );
}

async function handleChat(request, requestBody, env, ctx, corsHeaders) {
    if (!env.GEMINI_API_KEY || !env.AUTH_SECRET) {
        return jsonResponse({ error: "Server API key is not configured." }, 500, corsHeaders);
    }

    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const sessionCheck = await verifySessionToken(env.AUTH_SECRET, token);
    if (!sessionCheck.ok) {
        return jsonResponse({ error: "Unauthorized or expired session." }, 401, corsHeaders);
    }
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";

    if (typeof requestBody?.iv !== "string" || typeof requestBody?.ciphertext !== "string") {
        return jsonResponse({ error: "Invalid encrypted request payload." }, 400, corsHeaders);
    }

    const sessionAes = await deriveSessionAesKey(env.AUTH_SECRET, token);
    let decrypted;
    try {
        decrypted = await decryptJson(sessionAes.cryptoKey, requestBody.iv, requestBody.ciphertext);
    } catch {
        return jsonResponse({ error: "Failed to decrypt payload." }, 400, corsHeaders);
    }

    const sanitizedHistory = sanitizeHistory(decrypted?.history);
    if (!sanitizedHistory) {
        return jsonResponse({ error: "Invalid conversation history." }, 400, corsHeaders);
    }

    const latestMessageText = sanitizedHistory[sanitizedHistory.length - 1].parts[0].text;
    if (latestMessageText.length > MAX_MESSAGE_LENGTH) {
        return jsonResponse(
            { error: "メッセージは200文字以内で送信してください。" },
            400,
            corsHeaders
        );
    }

    const intent = String(decrypted?.judgment?.intent || "general").slice(0, 40);
    const forceRefresh = Boolean(decrypted?.forceRefresh || requestBody?.forceRefresh);
    const forceRethink = !forceRefresh && Boolean(decrypted?.forceRethink || requestBody?.forceRethink);
    const previousReply = forceRethink ? String(decrypted?.previousReply || "") : "";
    const searchEnabledByUser = decrypted?.searchEnabled !== false;
    const explicitNoSearch = !forceRefresh && !forceRethink && hasExplicitNoSearchDirective(latestMessageText);
    const explicitReSearch =
        !forceRefresh &&
        !forceRethink &&
        !explicitNoSearch &&
        searchEnabledByUser &&
        hasExplicitReSearchDirective(latestMessageText);
    const isReSearchIntent = forceRefresh || explicitReSearch;
    const requestedDepth = isReSearchIntent ? "advanced" : "basic";
    const isDynamicRealTime =
        isDateOrCountdownQuery(latestMessageText) || isWeatherQuery(latestMessageText, sanitizedHistory);
    const cacheEligible =
        !isDynamicRealTime && (forceRefresh || isCacheableKnowledgeQuery(sanitizedHistory, decrypted?.judgment, explicitNoSearch));
    const searchDisabledReason = forceRefresh
        ? ""
        : forceRethink
        ? "rethink"
        : !searchEnabledByUser
        ? "toggle_off"
        : explicitNoSearch
        ? "user_directive"
        : "";

    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const writeLine = (obj) => writer.write(textEncoder.encode(`${JSON.stringify(obj)}\n`));

    const streamTask = (async () => {
        try {
            const ipHash = await computeIpHash(env.AUTH_SECRET, clientIp);
            const deviceId = sanitizeDeviceId(decrypted?.deviceId);
            const adminEmail = String(env.ADMIN_EMAIL || ADMIN_EMAIL).trim().toLowerCase();
            let actorSub = "";
            let actorEmail = "";
            let actorName = "";
            let actorIsAdmin = false;
            if (typeof decrypted?.accountToken === "string" && decrypted.accountToken.trim()) {
                const acctCheck = await verifyAccountToken(env.AUTH_SECRET, decrypted.accountToken.trim());
                if (acctCheck.ok) {
                    actorSub = acctCheck.sub;
                    actorEmail = acctCheck.email;
                    actorIsAdmin = actorEmail.toLowerCase() === adminEmail;
                    if (env.CHAT_DB) {
                        try {
                            await ensureModerationSchema(env.CHAT_DB);
                            const uRow = await env.CHAT_DB.prepare("SELECT name FROM users WHERE google_sub = ?")
                                .bind(actorSub)
                                .first();
                            if (uRow?.name) actorName = String(uRow.name);
                        } catch {
                            // 安全に継続
                        }
                    }
                }
            }

            const actorCtx = {
                sub: actorSub,
                email: actorEmail,
                name: actorName,
                deviceId,
                ipHash,
                isAdmin: actorIsAdmin,
            };

            const respondStreamEncrypted = async (payloadObj) => {
                const enc = await encryptJson(sessionAes.cryptoKey, payloadObj);
                await writeLine({
                    type: "result",
                    ok: true,
                    encrypted: true,
                    iv: enc.iv,
                    ciphertext: enc.ciphertext,
                });
            };

            // 0a. アクティブな BAN / 一時制限 / 凍結チェック（管理者本人は自己ロック防止のため除外）
            const currentBanState = await getEffectiveBanState(env, actorCtx);
            if (currentBanState.blocked) {
                await respondStreamEncrypted({
                    banned: true,
                    banInfo: currentBanState,
                });
                return;
            }

            // 0b. 短時間連打・同一文連投の自動段階BANチェック（10分 -> 1時間 -> 24時間 -> 永久BAN）
            const spamCheck = await checkSpamFlood(env, {
                ...actorCtx,
                messageText: latestMessageText,
                isRetryOrRefresh: forceRefresh || forceRethink,
            });
            if (spamCheck.triggered) {
                const { banInfo, actionTaken } = await applyProgressiveSpamBan(env, actorCtx, spamCheck.detail);
                await recordRecentChatMessage(env, {
                    ...actorCtx,
                    messageText: latestMessageText,
                    intent,
                    flagged: true,
                    flagReason: spamCheck.detail,
                    actionTaken,
                });
                await respondStreamEncrypted({
                    banned: true,
                    banInfo,
                });
                return;
            }

            // 0c. 明確な暴言・ヘイト・性的加害・危険入力の事前チェック（3回警告で凍結）
            const severeAbuse = !actorIsAdmin ? detectSevereInputAbuse(latestMessageText) : null;
            if (severeAbuse) {
                const modOutcome = await applyWarningOrFreeze(env, actorCtx, severeAbuse.label);
                await recordRecentChatMessage(env, {
                    ...actorCtx,
                    messageText: latestMessageText,
                    intent,
                    flagged: true,
                    flagReason: severeAbuse.label,
                    actionTaken: modOutcome.actionTaken,
                });
                if (modOutcome.frozen) {
                    await respondStreamEncrypted({
                        banned: true,
                        banInfo: modOutcome.banInfo,
                    });
                    return;
                }
                await respondStreamEncrypted({
                    warningBlocked: true,
                    warningInfo: modOutcome.warningInfo,
                    reply: `安全ガイドラインによりこのメッセージは送信できません（${modOutcome.warningInfo.reason}）。警告 ${modOutcome.warningInfo.warningCount}/${modOutcome.warningInfo.maxWarnings} 回目です。あと${modOutcome.warningInfo.remaining}回でアカウント・端末が凍結されます。`,
                    intent,
                });
                return;
            }

            const basicCacheKey = cacheEligible ? buildSearchCacheKey(latestMessageText, "basic") : "";
            const advancedCacheKey = cacheEligible ? buildSearchCacheKey(latestMessageText, "advanced") : "";
            const legacyCacheKey = cacheEligible ? buildSearchCacheKey(latestMessageText, "legacy") : "";
            const matchedKnowledgeParts = !forceRethink ? findMatchingKnowledgeParts(sanitizedHistory, 3) : [];
            const isDateQuery = isDateOrCountdownQuery(latestMessageText);
            const [dateTimeContext, weatherContext] = await Promise.all([
                resolveJapanDateTimeContext(isDateQuery),
                resolveWeatherForQuery(sanitizedHistory, {
                    clientLocation: decrypted?.clientLocation || null,
                    cf: request?.cf || null,
                }),
            ]);

            const parseCachedValue = (raw) => {
                if (!raw) return null;
                try {
                    const parsed = JSON.parse(raw);
                    return typeof parsed?.reply === "string" && parsed.reply.trim() ? parsed : null;
                } catch {
                    return null;
                }
            };

            let basicCache = null;
            let advancedCache = null;
            let legacyCache = null;

            // 1. 深さ別（basic / advanced）キャッシュ読み取り（検索枠節約＆advanced 再検索解放を両立）
            if (!forceRethink && !explicitNoSearch && cacheEligible && env.SEARCH_CACHE) {
                try {
                    const [rawAdv, rawBasic, rawLegacy] = await Promise.all([
                        advancedCacheKey ? env.SEARCH_CACHE.get(advancedCacheKey) : Promise.resolve(null),
                        basicCacheKey ? env.SEARCH_CACHE.get(basicCacheKey) : Promise.resolve(null),
                        legacyCacheKey ? env.SEARCH_CACHE.get(legacyCacheKey) : Promise.resolve(null),
                    ]);
                    advancedCache = parseCachedValue(rawAdv);
                    basicCache = parseCachedValue(rawBasic);
                    legacyCache = parseCachedValue(rawLegacy);
                } catch (kvReadErr) {
                    const msg = kvReadErr instanceof Error ? kvReadErr.message : "KV get error";
                    console.error(JSON.stringify({ event: "kv_cache_get_error", message: msg }));
                }
            }

            // 再検索時（advanced）は advancedCache のみを24時間重複判定に使い、初回 basic 後でも advanced 再検索を実行可能にする
            const sameDepthCache = isReSearchIntent
                ? advancedCache
                : advancedCache || basicCache || legacyCache;

            // 2. isReSearchIntent (forceRefresh / 再検索指示) 時の24時間クールダウン & セッション/1分間再検索上限チェック
            let effectiveReSearch = isReSearchIntent;
            let searchLimitFallbackReason = "";
            if (isReSearchIntent) {
                const updatedAtMs = Date.parse(advancedCache?.updatedAt || "");
                const existingSource = advancedCache?.source === "ai" ? "ai" : "grounded";
                const within24Hours =
                    Boolean(advancedCache?.reply) &&
                    existingSource === "grounded" &&
                    Number.isFinite(updatedAtMs) &&
                    Date.now() - updatedAtMs < SEARCH_REFRESH_COOLDOWN_MS;

                if (within24Hours) {
                    effectiveReSearch = false;
                    searchLimitFallbackReason = "cooldown_24h";
                } else {
                    const quota = consumeRefreshQuota(sessionCheck.jti, clientIp);
                    if (!quota.allowed) {
                        effectiveReSearch = false;
                        searchLimitFallbackReason = "rate_limit";
                    }
                }
            }

            const existingCache = sameDepthCache;
            const referenceFallbackCache = existingCache || basicCache || legacyCache;
            const cacheAssisted = Boolean(!isReSearchIntent && !forceRethink && existingCache?.reply);
            const systemOptions = {
                searchDisabledReason: searchDisabledReason === "rethink" ? "" : searchDisabledReason,
                forceRethink,
                previousReply,
                cachedReferenceReply:
                    cacheAssisted || searchLimitFallbackReason ? referenceFallbackCache?.reply || "" : "",
                cachedUpdatedAt:
                    cacheAssisted || searchLimitFallbackReason
                        ? String(referenceFallbackCache?.updatedAt || "")
                        : "",
                searchLimitFallbackReason,
                knowledgeParts: matchedKnowledgeParts,
                dateTimeContext,
                weatherContext,
            };

            const isRealTimeHandledWithoutSearch =
                !effectiveReSearch &&
                (Boolean(weatherContext?.isWeatherQuery) ||
                    (isDateQuery && !/(?:価格|値段|いくら|相場|発売|在庫|ニュース|今どこ|現在位置)/i.test(latestMessageText)));

            const useSearch = effectiveReSearch
                ? true
                : isRealTimeHandledWithoutSearch || searchDisabledReason || searchLimitFallbackReason || cacheAssisted
                ? false
                : await resolveWebSearchNeed(
                      env.GEMINI_API_KEY,
                      sanitizedHistory,
                      decrypted?.judgment,
                      intent,
                      writeLine,
                      matchedKnowledgeParts
                  );

            const activeSearchDepth = effectiveReSearch ? "advanced" : "basic";
            const geminiResult = await callGeminiWithProgress(
                env.GEMINI_API_KEY,
                sanitizedHistory,
                systemOptions,
                decrypted?.judgment,
                useSearch,
                intent,
                writeLine,
                {
                    forceRethink,
                    tavilyApiKey: env.TAVILY_API_KEY || "",
                    searchDepth: activeSearchDepth,
                    queryText: latestMessageText,
                }
            );

            if (!geminiResult.ok) {
                if (geminiResult.safetyBlocked && !actorIsAdmin) {
                    const modOutcome = await applyWarningOrFreeze(
                        env,
                        actorCtx,
                        `Gemini安全フィルタ（${geminiResult.safetyCategory || "SAFETY"}）`
                    );
                    await recordRecentChatMessage(env, {
                        ...actorCtx,
                        messageText: latestMessageText,
                        intent,
                        flagged: true,
                        flagReason: `Gemini安全フィルタ（${geminiResult.safetyCategory || "SAFETY"}）`,
                        actionTaken: modOutcome.actionTaken,
                    });
                    if (modOutcome.frozen) {
                        await respondStreamEncrypted({
                            banned: true,
                            banInfo: modOutcome.banInfo,
                        });
                        return;
                    }
                    await respondStreamEncrypted({
                        warningBlocked: true,
                        warningInfo: modOutcome.warningInfo,
                        reply: `安全フィルタにより応答を制限しました。警告 ${modOutcome.warningInfo.warningCount}/${modOutcome.warningInfo.maxWarnings} 回目です。あと${modOutcome.warningInfo.remaining}回で凍結されます。`,
                        intent,
                    });
                    return;
                }
                if (
                    (cacheAssisted || searchLimitFallbackReason) &&
                    referenceFallbackCache?.reply &&
                    sanitizedHistory.length === 1
                ) {
                    const cachedGrounded = referenceFallbackCache?.source !== "ai";
                    await recordRecentChatMessage(env, {
                        ...actorCtx,
                        messageText: latestMessageText,
                        intent,
                        flagged: false,
                        flagReason: "",
                        actionTaken: "none",
                    });
                    const fallbackEncrypted = await encryptJson(sessionAes.cryptoKey, {
                        reply: referenceFallbackCache.reply,
                        grounded: cachedGrounded,
                        searchAttempted: false,
                        searchDisabledReason: searchLimitFallbackReason,
                        searchLimitFallbackReason,
                        fromCache: true,
                        cacheSource: referenceFallbackCache?.source === "ai" ? "ai" : "grounded",
                        cacheEligible: true,
                        updatedAt: String(referenceFallbackCache.updatedAt || ""),
                        updated: false,
                        searchQueries: Array.isArray(referenceFallbackCache.searchQueries)
                            ? referenceFallbackCache.searchQueries
                            : [],
                        searchSources: Array.isArray(referenceFallbackCache.searchSources)
                            ? referenceFallbackCache.searchSources
                            : [],
                        searchDepth: referenceFallbackCache?.searchDepth || requestedDepth,
                        mode: "cached",
                        intent,
                    });
                    await writeLine({
                        type: "result",
                        ok: true,
                        encrypted: true,
                        iv: fallbackEncrypted.iv,
                        ciphertext: fallbackEncrypted.ciphertext,
                    });
                    return;
                }
                const status = geminiResult.status === 429 ? 429 : 502;
                recordUpstreamErrorForActor(ipHash);
                await writeLine({ type: "result", ok: false, status });
                return;
            }

            // Gemini本文先頭が4.Aの明確な危険警告定型文なら警告カウント連動（通常質問は除外済み）
            if (!actorIsAdmin && typeof geminiResult.text === "string" && geminiResult.text.startsWith("その言葉は危険な行為を連想させます。")) {
                const modOutcome = await applyWarningOrFreeze(env, actorCtx, "危険行為を連想させる不適切入力");
                await recordRecentChatMessage(env, {
                    ...actorCtx,
                    messageText: latestMessageText,
                    intent,
                    flagged: true,
                    flagReason: "危険行為を連想させる不適切入力",
                    actionTaken: modOutcome.actionTaken,
                });
                if (modOutcome.frozen) {
                    await respondStreamEncrypted({
                        banned: true,
                        banInfo: modOutcome.banInfo,
                    });
                    return;
                }
                await respondStreamEncrypted({
                    warningBlocked: true,
                    warningInfo: modOutcome.warningInfo,
                    reply: `${geminiResult.text}\n\n（警告 ${modOutcome.warningInfo.warningCount}/${modOutcome.warningInfo.maxWarnings}：あと${modOutcome.warningInfo.remaining}回で凍結されます）`,
                    intent,
                });
                return;
            }

            // 3. KV 永久保存／上書き保存（search_depth をキーに含めて basic / advanced を独立保持）
            const targetSaveKey = cacheEligible ? buildSearchCacheKey(latestMessageText, activeSearchDepth) : "";
            let savedToCache = false;
            let savedAtIso = "";
            const isStandaloneTurn = sanitizedHistory.length === 1;
            const allowAiSave =
                cacheEligible &&
                !useSearch &&
                !searchLimitFallbackReason &&
                isStandaloneTurn &&
                (forceRethink || !existingCache);
            const shouldSave =
                targetSaveKey &&
                env.SEARCH_CACHE &&
                (useSearch
                    ? (isStandaloneTurn || effectiveReSearch) &&
                      shouldCacheSearchReply(geminiResult.text, geminiResult.searchHttpStatus, geminiResult.grounded)
                    : allowAiSave &&
                      shouldCacheSearchReply(geminiResult.text, 0, false, {
                          allowAiFallbackSave: true,
                          aiHttpStatus: geminiResult.httpStatus || 200,
                      }));

            if (shouldSave) {
                savedAtIso = new Date().toISOString();
                try {
                    await env.SEARCH_CACHE.put(
                        targetSaveKey,
                        JSON.stringify({
                            reply: geminiResult.text,
                            updatedAt: savedAtIso,
                            source: useSearch ? "grounded" : "ai",
                            searchDepth: useSearch ? activeSearchDepth : "none",
                            searchQueries: useSearch ? geminiResult.searchQueries || [] : [],
                            searchSources: useSearch ? geminiResult.searchSources || [] : [],
                        })
                    );
                    savedToCache = true;
                } catch (kvPutErr) {
                    const msg = kvPutErr instanceof Error ? kvPutErr.message : "KV put error";
                    console.error(JSON.stringify({ event: "kv_cache_put_error", message: msg }));
                }
            }

            const preservedGrounded =
                (cacheAssisted || searchLimitFallbackReason === "cooldown_24h") &&
                referenceFallbackCache?.source !== "ai"
                    ? true
                    : geminiResult.grounded;
            const encryptedReply = await encryptJson(sessionAes.cryptoKey, {
                reply: geminiResult.text,
                grounded: preservedGrounded,
                searchAttempted: Boolean(useSearch),
                searchDisabledReason: searchLimitFallbackReason || searchDisabledReason,
                searchLimitFallbackReason,
                fromCache: false,
                cacheAssisted,
                knowledgeAssisted: matchedKnowledgeParts.length > 0,
                weatherAssisted: Boolean(weatherContext?.ok),
                weatherFromCurrentLocation: Boolean(weatherContext?.fromCurrentLocation),
                weatherLocationSource: String(weatherContext?.locationSource || ""),
                dateTimeAssisted: Boolean(isDateQuery),
                cacheSource: preservedGrounded ? "grounded" : "ai",
                cacheEligible,
                updatedAt: savedToCache ? savedAtIso : String(referenceFallbackCache?.updatedAt || ""),
                updated: Boolean((effectiveReSearch || forceRethink) && savedToCache),
                rethunk: forceRethink,
                searchQueries:
                    geminiResult.searchQueries?.length > 0
                        ? geminiResult.searchQueries
                        : (cacheAssisted || searchLimitFallbackReason === "cooldown_24h") &&
                          Array.isArray(referenceFallbackCache?.searchQueries)
                        ? referenceFallbackCache.searchQueries
                        : [],
                searchSources:
                    geminiResult.searchSources?.length > 0
                        ? geminiResult.searchSources
                        : (cacheAssisted || searchLimitFallbackReason === "cooldown_24h") &&
                          Array.isArray(referenceFallbackCache?.searchSources)
                        ? referenceFallbackCache.searchSources
                        : [],
                searchDepth: useSearch
                    ? activeSearchDepth
                    : searchLimitFallbackReason === "cooldown_24h"
                    ? "advanced"
                    : referenceFallbackCache?.searchDepth || requestedDepth,
                mode: geminiResult.mode,
                intent: geminiResult.intent || intent,
            });

            await recordRecentChatMessage(env, {
                ...actorCtx,
                messageText: latestMessageText,
                intent: geminiResult.intent || intent,
                flagged: false,
                flagReason: "",
                actionTaken: "none",
            });

            await writeLine({
                type: "result",
                ok: true,
                encrypted: true,
                iv: encryptedReply.iv,
                ciphertext: encryptedReply.ciphertext,
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Unknown stream error";
            console.error(JSON.stringify({ event: "chat_stream_error", message: msg }));
            await writeLine({ type: "result", ok: false, status: 500 });
        } finally {
            await writer.close();
        }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(streamTask);
    }

    return new Response(readable, {
        status: 200,
        headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store",
            ...corsHeaders,
        },
    });
}

async function fetchGoogleJwks(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && Array.isArray(cachedGoogleJwks) && now - cachedGoogleJwksAt < GOOGLE_JWKS_CACHE_TTL_MS) {
        return cachedGoogleJwks;
    }
    const resp = await fetch(GOOGLE_JWKS_URL, {
        headers: { Accept: "application/json" },
    });
    if (!resp.ok) {
        throw new Error(`Failed to load Google JWKS: ${resp.status}`);
    }
    const data = await resp.json();
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    cachedGoogleJwks = keys;
    cachedGoogleJwksAt = now;
    return keys;
}

async function verifyGoogleIdToken(idToken, expectedClientId) {
    if (typeof idToken !== "string") return { ok: false, reason: "missing_token" };
    const parts = idToken.trim().split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed_jwt" };
    const [headerB64, payloadB64, sigB64] = parts;

    let header;
    let payload;
    try {
        header = JSON.parse(textDecoder.decode(base64UrlToBytes(headerB64)));
        payload = JSON.parse(textDecoder.decode(base64UrlToBytes(payloadB64)));
    } catch {
        return { ok: false, reason: "invalid_jwt_encoding" };
    }

    if (header?.alg !== "RS256" || !header?.kid) {
        return { ok: false, reason: "unsupported_alg" };
    }

    const iss = String(payload?.iss || "");
    if (iss !== "https://accounts.google.com" && iss !== "accounts.google.com") {
        return { ok: false, reason: "invalid_issuer" };
    }
    if (String(payload?.aud || "") !== expectedClientId) {
        return { ok: false, reason: "audience_mismatch" };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload?.exp !== "number" || payload.exp <= nowSec - 60) {
        return { ok: false, reason: "token_expired" };
    }
    if (payload?.email_verified !== true) {
        return { ok: false, reason: "email_not_verified" };
    }

    const sub = String(payload?.sub || "").trim();
    const email = String(payload?.email || "").trim();
    if (!sub || !email) {
        return { ok: false, reason: "missing_claims" };
    }

    let keys = await fetchGoogleJwks(false);
    let jwk = keys.find((k) => k?.kid === header.kid && k?.kty === "RSA");
    if (!jwk) {
        keys = await fetchGoogleJwks(true);
        jwk = keys.find((k) => k?.kid === header.kid && k?.kty === "RSA");
    }
    if (!jwk) {
        return { ok: false, reason: "unknown_kid" };
    }

    const cryptoKey = await crypto.subtle.importKey(
        "jwk",
        jwk,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
    );
    const sigBytes = base64UrlToBytes(sigB64);
    const signedBytes = textEncoder.encode(`${headerB64}.${payloadB64}`);
    const verified = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", cryptoKey, sigBytes, signedBytes);
    if (!verified) {
        return { ok: false, reason: "invalid_signature" };
    }

    return {
        ok: true,
        sub: sub.slice(0, 128),
        email: email.slice(0, 160),
        name: String(payload?.name || email.split("@")[0] || "ゲスト").trim().slice(0, 80),
        picture: sanitizeSearchSourceUrl(payload?.picture || ""),
    };
}

async function issueAccountToken(authSecret, sub, email) {
    const payload = {
        typ: "santa_account",
        sub,
        email,
        jti: crypto.randomUUID(),
        exp: Date.now() + ACCOUNT_TOKEN_TTL_MS,
    };
    const payloadPart = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
    const sigBytes = await signHmacSha256(authSecret, payloadPart);
    return `${payloadPart}.${bytesToBase64Url(sigBytes)}`;
}

async function verifyAccountToken(authSecret, token) {
    if (typeof token !== "string" || !token.includes(".")) return { ok: false };
    const parts = token.split(".");
    if (parts.length !== 2) return { ok: false };
    const [payloadPart, sigPart] = parts;
    if (!payloadPart || !sigPart) return { ok: false };

    const expectedSig = await signHmacSha256(authSecret, payloadPart);
    let providedSig;
    try {
        providedSig = base64UrlToBytes(sigPart);
    } catch {
        return { ok: false };
    }
    if (providedSig.byteLength !== expectedSig.byteLength || !constantTimeEqualBytes(providedSig, expectedSig)) {
        return { ok: false };
    }
    try {
        const payload = JSON.parse(textDecoder.decode(base64UrlToBytes(payloadPart)));
        if (
            payload?.typ === "santa_account" &&
            typeof payload?.sub === "string" &&
            typeof payload?.email === "string" &&
            typeof payload?.exp === "number" &&
            payload.exp > Date.now()
        ) {
            return { ok: true, sub: payload.sub, email: payload.email };
        }
    } catch {
        return { ok: false };
    }
    return { ok: false };
}

function formatUserRowForClient(row, adminEmail) {
    if (!row) return null;
    const isAdmin = String(row.email || "").toLowerCase() === adminEmail.toLowerCase();
    return {
        sub: String(row.google_sub || ""),
        email: String(row.email || ""),
        name: String(row.name || ""),
        picture: String(row.picture || ""),
        status: isAdmin ? "approved" : String(row.status || "unrequested"),
        isAdmin,
        requestReason: String(row.request_reason || ""),
        requestedAt: String(row.requested_at || ""),
        reviewedAt: String(row.reviewed_at || ""),
    };
}

function sanitizeConversationMessagesForDb(rawMessages) {
    if (!Array.isArray(rawMessages)) return [];
    const cleaned = [];
    for (const item of rawMessages.slice(-MAX_SAVED_MESSAGES_PER_CONV)) {
        const role = item?.role === "model" ? "model" : item?.role === "user" ? "user" : null;
        const text = typeof item?.text === "string" ? item.text.trim().slice(0, 4000) : "";
        if (!role || !text) continue;
        const safeMeta = {};
        if (item?.meta && typeof item.meta === "object") {
            if (typeof item.meta.badge === "string") safeMeta.badge = item.meta.badge.slice(0, 60);
            if (typeof item.meta.badgeIcon === "string") safeMeta.badgeIcon = item.meta.badgeIcon.slice(0, 40);
            if (typeof item.meta.searchFooterText === "string") {
                safeMeta.searchFooterText = item.meta.searchFooterText.slice(0, 140);
            }
            if (typeof item.meta.searchFooterIcon === "string") {
                safeMeta.searchFooterIcon = item.meta.searchFooterIcon.slice(0, 40);
            }
            if (typeof item.meta.searchFooterClass === "string") {
                safeMeta.searchFooterClass = item.meta.searchFooterClass.slice(0, 50);
            }
            if (Array.isArray(item.meta.searchQueries)) {
                safeMeta.searchQueries = item.meta.searchQueries
                    .map((q) => String(q || "").trim().slice(0, 80))
                    .filter(Boolean)
                    .slice(0, 5);
            }
            if (Array.isArray(item.meta.searchSources)) {
                safeMeta.searchSources = item.meta.searchSources
                    .map((s) => {
                        const safeUrl = sanitizeSearchSourceUrl(s?.url);
                        if (!safeUrl) return null;
                        return {
                            title: String(s?.title || "").trim().slice(0, 90),
                            url: safeUrl,
                            domain: String(s?.domain || "").trim().slice(0, 60),
                        };
                    })
                    .filter(Boolean)
                    .slice(0, 5);
            }
        }
        cleaned.push({ role, text, meta: safeMeta });
    }
    return cleaned;
}

function upsertUserAndFormatSqlHelper() {} // placeholder removed
async function upsertGoogleUserAndFetchRow(env, idCheck, adminEmail) {
    const nowIso = new Date().toISOString();
    const isAdmin = idCheck.email.toLowerCase() === adminEmail.toLowerCase();
    const existing = await env.CHAT_DB.prepare("SELECT * FROM users WHERE google_sub = ?")
        .bind(idCheck.sub)
        .first();

    if (!existing) {
        const initialStatus = isAdmin ? "approved" : "unrequested";
        await env.CHAT_DB.prepare(
            `INSERT INTO users (google_sub, email, name, picture, status, request_reason, requested_at, reviewed_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, '', '', ?, ?, ?)`
        )
            .bind(
                idCheck.sub,
                idCheck.email,
                idCheck.name,
                idCheck.picture,
                initialStatus,
                isAdmin ? nowIso : "",
                nowIso,
                nowIso
            )
            .run();
    } else {
        const nextStatus = isAdmin ? "approved" : String(existing.status || "unrequested");
        const nextName = existing.status === "pending" && existing.name ? existing.name : idCheck.name;
        await env.CHAT_DB.prepare(
            `UPDATE users SET email = ?, name = ?, picture = ?, status = ?, updated_at = ? WHERE google_sub = ?`
        )
            .bind(idCheck.email, nextName, idCheck.picture, nextStatus, nowIso, idCheck.sub)
            .run();
    }

    const row = await env.CHAT_DB.prepare("SELECT * FROM users WHERE google_sub = ?")
        .bind(idCheck.sub)
        .first();
    return { row, isAdmin };
}

async function resolveOptionalAccountContext(env, accountTokenRaw, adminEmail) {
    if (typeof accountTokenRaw !== "string" || !accountTokenRaw.trim()) {
        return { sub: "", email: "", name: "", isAdmin: false, status: "" };
    }
    const check = await verifyAccountToken(env.AUTH_SECRET, accountTokenRaw.trim());
    if (!check.ok) {
        return { sub: "", email: "", name: "", isAdmin: false, status: "" };
    }
    const row = env.CHAT_DB
        ? await env.CHAT_DB.prepare("SELECT google_sub, email, name, status FROM users WHERE google_sub = ?")
              .bind(check.sub)
              .first()
        : null;
    const email = String(row?.email || check.email || "");
    const isAdmin = email.toLowerCase() === adminEmail.toLowerCase();
    return {
        sub: String(check.sub),
        email,
        name: String(row?.name || ""),
        isAdmin,
        status: isAdmin ? "approved" : String(row?.status || "unrequested"),
    };
}

function getBanSeverityRank(banType) {
    if (banType === "perm_ban") return 4;
    if (banType === "freeze") return 3;
    if (banType === "temp_ban") return 2;
    return 1;
}

function getSubjectTypeRank(subjectKey, subjectType) {
    if (subjectType === "google" || String(subjectKey || "").startsWith("sub:")) return 3;
    if (subjectType === "device" || String(subjectKey || "").startsWith("dev:")) return 2;
    return 1;
}

function groupModerationSubjects(items) {
    const list = Array.isArray(items) ? items : [];
    const n = list.length;
    if (n === 0) return [];

    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x) => {
        while (parent[x] !== x) {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        return x;
    };
    const unite = (a, b) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[rb] = ra;
    };

    const tokenOwner = new Map();
    const bindToken = (idx, tok) => {
        if (!tok) return;
        const prev = tokenOwner.get(tok);
        if (prev === undefined) {
            tokenOwner.set(tok, idx);
        } else {
            unite(prev, idx);
        }
    };

    for (let i = 0; i < n; i += 1) {
        const m = list[i] || {};
        const key = String(m.subjectKey || "").trim();
        if (key) bindToken(i, `key:${key}`);
        const subVal = String(m.googleSub || (key.startsWith("sub:") ? key.slice(4) : m.subjectType === "google" ? m.subjectValue : "") || "").trim();
        const devVal = String(m.lastDeviceId || (key.startsWith("dev:") ? key.slice(4) : m.subjectType === "device" ? m.subjectValue : "") || "").trim();
        const ipVal = String(m.lastIpHash || (key.startsWith("ip:") ? key.slice(3) : m.subjectType === "ip" ? m.subjectValue : "") || "").trim();
        const emailVal = String(m.lastUserEmail || m.email || "").trim().toLowerCase();

        if (subVal) bindToken(i, `sub:${subVal}`);
        if (devVal) bindToken(i, `dev:${devVal}`);
        if (ipVal) bindToken(i, `ip:${ipVal}`);
        if (emailVal) bindToken(i, `email:${emailVal}`);
    }

    const clusters = new Map();
    for (let i = 0; i < n; i += 1) {
        const root = find(i);
        if (!clusters.has(root)) clusters.set(root, []);
        clusters.get(root).push(list[i]);
    }

    const grouped = [];
    for (const members of clusters.values()) {
        const sortedForPrimary = [...members].sort((a, b) => {
            const sevDiff = getBanSeverityRank(b.banType) - getBanSeverityRank(a.banType);
            if (sevDiff !== 0) return sevDiff;
            const typeDiff = getSubjectTypeRank(b.subjectKey, b.subjectType) - getSubjectTypeRank(a.subjectKey, a.subjectType);
            if (typeDiff !== 0) return typeDiff;
            return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
        });
        const sortedForSev = [...members].sort((a, b) => {
            const sevDiff = getBanSeverityRank(b.banType) - getBanSeverityRank(a.banType);
            if (sevDiff !== 0) return sevDiff;
            return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
        });

        const primary = sortedForPrimary[0];
        const sevWinner = sortedForSev[0];
        const subjectKeys = [];
        let googleSub = "";
        let lastDeviceId = "";
        let lastIpHash = "";
        let lastUserEmail = "";
        let maxWarn = 0;
        let maxSpamStage = 0;
        let maxRemainingMs = 0;
        let latestUpdatedAt = "";
        let banReason = "";

        for (const m of members) {
            const k = String(m.subjectKey || "").trim();
            if (k && !subjectKeys.includes(k)) subjectKeys.push(k);
            if (!googleSub) {
                googleSub = String(m.googleSub || (k.startsWith("sub:") ? k.slice(4) : m.subjectType === "google" ? m.subjectValue : "") || "").trim();
            }
            if (!lastDeviceId) {
                lastDeviceId = String(m.lastDeviceId || (k.startsWith("dev:") ? k.slice(4) : m.subjectType === "device" ? m.subjectValue : "") || "").trim();
            }
            if (!lastIpHash) {
                lastIpHash = String(m.lastIpHash || (k.startsWith("ip:") ? k.slice(3) : m.subjectType === "ip" ? m.subjectValue : "") || "").trim();
            }
            if (!lastUserEmail) {
                lastUserEmail = String(m.lastUserEmail || m.email || "").trim();
            }
            maxWarn = Math.max(maxWarn, Number(m.warningCount || 0));
            maxSpamStage = Math.max(maxSpamStage, Number(m.spamStage || 0));
            maxRemainingMs = Math.max(maxRemainingMs, Number(m.remainingMs || 0));
            if (String(m.updatedAt || "") > latestUpdatedAt) {
                latestUpdatedAt = String(m.updatedAt || "");
            }
            if (!banReason && m.banReason) {
                banReason = String(m.banReason || "");
            }
        }

        const banType = String(sevWinner.banType || primary.banType || "none");
        grouped.push({
            ...primary,
            banType,
            stageLabel: formatBanStageLabel(banType, maxSpamStage) || String(sevWinner.stageLabel || primary.stageLabel || ""),
            banReason: String(sevWinner.banReason || banReason || ""),
            warningCount: maxWarn,
            spamStage: maxSpamStage,
            remainingMs: maxRemainingMs,
            updatedAt: latestUpdatedAt || String(primary.updatedAt || ""),
            googleSub,
            lastDeviceId,
            lastIpHash,
            lastUserEmail,
            label: lastUserEmail || String(primary.label || primary.subjectKey || ""),
            subjectKeys,
        });
    }

    return grouped.sort((a, b) => {
        const sevDiff = getBanSeverityRank(b.banType) - getBanSeverityRank(a.banType);
        if (sevDiff !== 0) return sevDiff;
        return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });
}

async function resetModerationForKeys(db, { subjectKeys = [], googleSub = "", deviceId = "", ipHash = "" } = {}) {
    const nowIso = new Date().toISOString();
    const allKeys = new Set(subjectKeys.filter(Boolean));
    if (googleSub) allKeys.add(`sub:${googleSub}`);
    if (deviceId) allKeys.add(`dev:${deviceId}`);
    if (ipHash) allKeys.add(`ip:${ipHash}`);

    const ipSet = new Set(ipHash ? [ipHash] : []);
    const devSet = new Set(deviceId ? [deviceId] : []);
    const subSet = new Set(googleSub ? [googleSub] : []);

    for (const k of allKeys) {
        if (k.startsWith("ip:")) ipSet.add(k.slice(3));
        if (k.startsWith("dev:")) devSet.add(k.slice(4));
        if (k.startsWith("sub:")) subSet.add(k.slice(4));
    }

    if (db) {
        // 連動している sub / dev / ip 行をすべて収集してから一括解除（ログアウト後も確実に解除）
        for (const key of Array.from(allKeys)) {
            const row = await db.prepare("SELECT * FROM moderation_subjects WHERE subject_key = ?").bind(key).first();
            if (!row) continue;
            if (row.last_ip_hash) {
                ipSet.add(String(row.last_ip_hash));
                allKeys.add(`ip:${row.last_ip_hash}`);
            }
            if (row.last_device_id) {
                devSet.add(String(row.last_device_id));
                allKeys.add(`dev:${row.last_device_id}`);
            }
            if (row.subject_type === "google" && row.subject_value) {
                subSet.add(String(row.subject_value));
                allKeys.add(`sub:${row.subject_value}`);
            }
        }

        const allRowsRes = await db
            .prepare(
                `SELECT * FROM moderation_subjects
                 ORDER BY CASE ban_type WHEN 'perm_ban' THEN 0 WHEN 'freeze' THEN 1 WHEN 'temp_ban' THEN 2 ELSE 3 END, updated_at DESC
                 LIMIT 160`
            )
            .all();
        for (const row of allRowsRes?.results || []) {
            const rKey = String(row.subject_key || "");
            const rIp = String(row.last_ip_hash || (row.subject_type === "ip" ? row.subject_value : ""));
            const rDev = String(row.last_device_id || (row.subject_type === "device" ? row.subject_value : ""));
            const rSub = row.subject_type === "google" ? String(row.subject_value || "") : "";
            if (allKeys.has(rKey) || (rIp && ipSet.has(rIp)) || (rDev && devSet.has(rDev)) || (rSub && subSet.has(rSub))) {
                if (rKey) allKeys.add(rKey);
                if (rIp) allKeys.add(`ip:${rIp}`);
                if (rDev) allKeys.add(`dev:${rDev}`);
                if (rSub) allKeys.add(`sub:${rSub}`);
            }
        }

        for (const key of allKeys) {
            await db
                .prepare(
                    `UPDATE moderation_subjects
                     SET warning_count = 0, spam_stage = 0, ban_type = 'none', ban_reason = '', ban_until = '', updated_at = ?
                     WHERE subject_key = ?`
                )
                .bind(nowIso, key)
                .run();
        }
        for (const sVal of subSet) {
            await db
                .prepare(
                    `UPDATE moderation_subjects
                     SET warning_count = 0, spam_stage = 0, ban_type = 'none', ban_reason = '', ban_until = '', updated_at = ?
                     WHERE subject_value = ? OR subject_key = ?`
                )
                .bind(nowIso, sVal, `sub:${sVal}`)
                .run();
        }
        for (const key of allKeys) {
            await db
                .prepare(
                    `UPDATE appeals SET status = 'approved', admin_note = CASE WHEN admin_note = '' THEN '管理者により解除済み' ELSE admin_note END, reviewed_at = ?
                     WHERE subject_key = ? AND status = 'pending'`
                )
                .bind(nowIso, key)
                .run();
        }
        for (const sVal of subSet) {
            await db
                .prepare(`UPDATE appeals SET status = 'approved', reviewed_at = ? WHERE google_sub = ? AND status = 'pending'`)
                .bind(nowIso, sVal)
                .run();
        }
        return;
    }

    for (const [k, row] of inMemoryModerationStore.entries()) {
        const rIp = String(row.last_ip_hash || (row.subject_type === "ip" ? row.subject_value : ""));
        const rDev = String(row.last_device_id || (row.subject_type === "device" ? row.subject_value : ""));
        const rSub = row.subject_type === "google" ? String(row.subject_value || "") : "";
        if (allKeys.has(k) || (rIp && ipSet.has(rIp)) || (rDev && devSet.has(rDev)) || (rSub && subSet.has(rSub))) {
            allKeys.add(k);
        }
    }
    for (const key of allKeys) {
        const prev = inMemoryModerationStore.get(key);
        if (prev) {
            inMemoryModerationStore.set(key, {
                ...prev,
                warning_count: 0,
                spam_stage: 0,
                ban_type: "none",
                ban_reason: "",
                ban_until: "",
                updated_at: nowIso,
            });
        }
    }
    for (const app of inMemoryAppealsStore) {
        if (app.status === "pending" && (allKeys.has(app.subject_key) || (app.google_sub && subSet.has(app.google_sub)))) {
            app.status = "approved";
            app.reviewed_at = nowIso;
        }
    }
}

async function handleAccountAction(request, requestBody, env, corsHeaders) {
    if (!env.AUTH_SECRET || !env.CHAT_DB) {
        return jsonResponse({ error: "Account database is not configured." }, 500, corsHeaders);
    }

    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const sessionCheck = await verifySessionToken(env.AUTH_SECRET, token, "chat");
    if (!sessionCheck.ok) {
        return jsonResponse({ error: "Unauthorized or expired session." }, 401, corsHeaders);
    }

    if (typeof requestBody?.iv !== "string" || typeof requestBody?.ciphertext !== "string") {
        return jsonResponse({ error: "Invalid encrypted request payload." }, 400, corsHeaders);
    }

    const sessionAes = await deriveSessionAesKey(env.AUTH_SECRET, token);
    let decrypted;
    try {
        decrypted = await decryptJson(sessionAes.cryptoKey, requestBody.iv, requestBody.ciphertext);
    } catch {
        return jsonResponse({ error: "Failed to decrypt payload." }, 400, corsHeaders);
    }

    await ensureModerationSchema(env.CHAT_DB);
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const ipHash = await computeIpHash(env.AUTH_SECRET, clientIp);
    const deviceId = sanitizeDeviceId(decrypted?.deviceId);
    const op = String(decrypted?.op || "");
    const adminEmail = String(env.ADMIN_EMAIL || ADMIN_EMAIL).trim().toLowerCase();
    const clientId = String(env.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID).trim();

    const respondEncrypted = async (obj) => {
        const enc = await encryptJson(sessionAes.cryptoKey, obj);
        return jsonResponse({ ok: true, encrypted: true, ...enc }, 200, corsHeaders);
    };

    if (op === "check_ban_status") {
        const optAcct = await resolveOptionalAccountContext(env, decrypted?.accountToken, adminEmail);
        const banInfo = await getEffectiveBanState(env, {
            sub: optAcct.sub,
            deviceId,
            ipHash,
            isAdmin: optAcct.isAdmin,
        });
        return respondEncrypted({ ok: true, banInfo });
    }

    if (op === "submit_appeal") {
        const optAcct = await resolveOptionalAccountContext(env, decrypted?.accountToken, adminEmail);
        const banInfo = await getEffectiveBanState(env, {
            sub: optAcct.sub,
            deviceId,
            ipHash,
            isAdmin: optAcct.isAdmin,
        });
        if (!banInfo.blocked) {
            return respondEncrypted({ ok: false, error: "現在制限・凍結されていないため、復活申請は不要です。", banInfo });
        }
        if (banInfo.appealPending || !banInfo.canAppeal) {
            return respondEncrypted({
                ok: false,
                error: "すでに復活申請を送信済みです。管理者の確認をお待ちください。",
                banInfo,
            });
        }
        const reasonText = String(decrypted?.reason || "").trim().slice(0, 400);
        if (reasonText.length < 4) {
            return respondEncrypted({ ok: false, error: "復活を希望する理由・反省内容などを4文字以上で入力してください。" });
        }
        const appealId = `apl_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
        const nowIso = new Date().toISOString();
        const subjectKey = banInfo.subjectKey || (optAcct.sub ? `sub:${optAcct.sub}` : deviceId ? `dev:${deviceId}` : `ip:${ipHash}`);
        await env.CHAT_DB.prepare(
            `INSERT INTO appeals
             (id, created_at, subject_key, google_sub, user_email, user_name, device_id, ip_hash, ban_type, ban_reason, appeal_message, status, admin_note, reviewed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '')`
        )
            .bind(
                appealId,
                nowIso,
                subjectKey,
                optAcct.sub || "",
                optAcct.email || "",
                optAcct.name || "",
                deviceId || "",
                ipHash,
                banInfo.banType || "freeze",
                String(banInfo.banReason || "").slice(0, 240),
                reasonText
            )
            .run();
        const refreshedBanInfo = await getEffectiveBanState(env, {
            sub: optAcct.sub,
            deviceId,
            ipHash,
            isAdmin: optAcct.isAdmin,
        });
        return respondEncrypted({
            ok: true,
            appealId,
            banInfo: refreshedBanInfo,
        });
    }

    if (op === "google_login") {
        const idCheck = await verifyGoogleIdToken(decrypted?.idToken, clientId);
        if (!idCheck.ok) {
            return respondEncrypted({ ok: false, error: "Googleアカウントの確認に失敗しました。", reason: idCheck.reason });
        }
        const { row, isAdmin } = await upsertGoogleUserAndFetchRow(env, idCheck, adminEmail);
        const accountToken = await issueAccountToken(env.AUTH_SECRET, idCheck.sub, idCheck.email);
        const banInfo = await getEffectiveBanState(env, {
            sub: idCheck.sub,
            deviceId,
            ipHash,
            isAdmin,
        });
        return respondEncrypted({
            ok: true,
            accountToken,
            user: formatUserRowForClient(row, adminEmail),
            banInfo,
        });
    }

    const acctCheck = await verifyAccountToken(env.AUTH_SECRET, decrypted?.accountToken);
    if (!acctCheck.ok) {
        return respondEncrypted({ ok: false, error: "アカウントセッションが期限切れです。もう一度ログインしてください。", code: "ACCOUNT_AUTH_EXPIRED" });
    }

    const userRow = await env.CHAT_DB.prepare("SELECT * FROM users WHERE google_sub = ?")
        .bind(acctCheck.sub)
        .first();
    if (!userRow) {
        return respondEncrypted({ ok: false, error: "アカウント情報が見つかりません。" });
    }
    const userClient = formatUserRowForClient(userRow, adminEmail);
    const currentBanState = await getEffectiveBanState(env, {
        sub: userClient.sub,
        deviceId,
        ipHash,
        isAdmin: userClient.isAdmin,
    });

    if (op === "account_status") {
        return respondEncrypted({ ok: true, user: userClient, banInfo: currentBanState });
    }

    if (op === "submit_request") {
        if (currentBanState.blocked) {
            return respondEncrypted({ ok: false, error: "制限・凍結中のため利用申請は送信できません。", banInfo: currentBanState });
        }
        if (userClient.status === "approved") {
            return respondEncrypted({ ok: true, user: userClient, banInfo: currentBanState });
        }
        const reason = String(decrypted?.reason || "").trim().slice(0, 300);
        const displayName = String(decrypted?.displayName || userClient.name || "").trim().slice(0, 60);
        if (reason.length < 2) {
            return respondEncrypted({ ok: false, error: "利用したい理由を2文字以上で入力してください。" });
        }
        const nowIso = new Date().toISOString();
        await env.CHAT_DB.prepare(
            `UPDATE users SET name = ?, status = 'pending', request_reason = ?, requested_at = ?, updated_at = ? WHERE google_sub = ?`
        )
            .bind(displayName || userClient.name, reason, nowIso, nowIso, userClient.sub)
            .run();
        const updatedRow = await env.CHAT_DB.prepare("SELECT * FROM users WHERE google_sub = ?")
            .bind(userClient.sub)
            .first();
        return respondEncrypted({ ok: true, user: formatUserRowForClient(updatedRow, adminEmail), banInfo: currentBanState });
    }

    if (op === "admin_list_requests" || op === "admin_review_request" || op.startsWith("admin_")) {
        return respondEncrypted({ ok: false, error: "管理操作は専用管理サイトからのみ利用できます。" });
    }

    // ここから下は承認済みユーザー専用の会話履歴操作（凍結・BAN中は「閲覧のみ」許可、保存・削除は禁止）
    if (userClient.status !== "approved") {
        return respondEncrypted({ ok: false, error: "承認済みのアカウントのみ履歴を利用できます。" });
    }

    if (op === "list_conversations") {
        const res = await env.CHAT_DB.prepare(
            `SELECT id, title, messages_json, updated_at FROM conversations WHERE google_sub = ? ORDER BY updated_at DESC LIMIT ?`
        )
            .bind(userClient.sub, MAX_SAVED_CONVERSATIONS_PER_USER)
            .all();
        const conversations = (res?.results || []).map((row) => {
            let msgCount = 0;
            try {
                const arr = JSON.parse(row.messages_json || "[]");
                msgCount = Array.isArray(arr) ? arr.length : 0;
            } catch {
                msgCount = 0;
            }
            return {
                id: String(row.id || ""),
                title: String(row.title || "サンタさんとの会話"),
                messageCount: msgCount,
                updatedAt: String(row.updated_at || ""),
            };
        });
        return respondEncrypted({ ok: true, conversations, banInfo: currentBanState });
    }

    if (op === "load_conversation") {
        const convId = String(decrypted?.conversationId || "").trim().slice(0, 80);
        if (!convId) {
            return respondEncrypted({ ok: false, error: "会話IDが指定されていません。" });
        }
        const row = await env.CHAT_DB.prepare(
            `SELECT id, title, messages_json, thoughts_json, updated_at FROM conversations WHERE id = ? AND google_sub = ?`
        )
            .bind(convId, userClient.sub)
            .first();
        if (!row) {
            return respondEncrypted({ ok: false, error: "会話が見つかりません。" });
        }
        let messages = [];
        let thoughts = [];
        try {
            messages = JSON.parse(row.messages_json || "[]");
            thoughts = JSON.parse(row.thoughts_json || "[]");
        } catch {
            messages = [];
            thoughts = [];
        }
        return respondEncrypted({
            ok: true,
            conversation: {
                id: String(row.id),
                title: String(row.title || "サンタさんとの会話"),
                messages: Array.isArray(messages) ? messages : [],
                thoughts: Array.isArray(thoughts) ? thoughts : [],
                updatedAt: String(row.updated_at || ""),
            },
            banInfo: currentBanState,
        });
    }

    if (currentBanState.blocked) {
        return respondEncrypted({
            ok: false,
            error: "制限・凍結中のため会話の保存・削除はできません（過去の会話の閲覧のみ可能です）。",
            banned: true,
            banInfo: currentBanState,
        });
    }

    if (op === "save_conversation") {
        const convId = String(decrypted?.conversationId || "").trim().slice(0, 80);
        if (!convId || !/^[a-zA-Z0-9_-]{8,80}$/.test(convId)) {
            return respondEncrypted({ ok: false, error: "不正な会話IDです。" });
        }
        const safeMessages = sanitizeConversationMessagesForDb(decrypted?.messages);
        if (safeMessages.length === 0) {
            return respondEncrypted({ ok: true, skipped: true });
        }
        const firstUserMsg = safeMessages.find((m) => m.role === "user")?.text || "サンタさんとの会話";
        const title = String(decrypted?.title || firstUserMsg).trim().replace(/\s+/g, " ").slice(0, 48);
        const safeThoughts = Array.isArray(decrypted?.thoughts)
            ? decrypted.thoughts
                  .map((t) => (typeof t === "string" ? t.trim().slice(0, 120) : ""))
                  .filter(Boolean)
                  .slice(-8)
            : [];
        const existingConv = await env.CHAT_DB.prepare("SELECT google_sub FROM conversations WHERE id = ?")
            .bind(convId)
            .first();
        if (existingConv && existingConv.google_sub !== userClient.sub) {
            return respondEncrypted({ ok: false, error: "この会話を更新する権限がありません。" });
        }
        const nowIso = new Date().toISOString();
        if (!existingConv) {
            await env.CHAT_DB.prepare(
                `INSERT INTO conversations (id, google_sub, title, messages_json, thoughts_json, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`
            )
                .bind(
                    convId,
                    userClient.sub,
                    title,
                    JSON.stringify(safeMessages),
                    JSON.stringify(safeThoughts),
                    nowIso,
                    nowIso
                )
                .run();
        } else {
            await env.CHAT_DB.prepare(
                `UPDATE conversations SET title = ?, messages_json = ?, thoughts_json = ?, updated_at = ? WHERE id = ? AND google_sub = ?`
            )
                .bind(title, JSON.stringify(safeMessages), JSON.stringify(safeThoughts), nowIso, convId, userClient.sub)
                .run();
        }
        return respondEncrypted({ ok: true, id: convId, title, updatedAt: nowIso });
    }

    if (op === "delete_conversation") {
        const convId = String(decrypted?.conversationId || "").trim().slice(0, 80);
        if (!convId) {
            return respondEncrypted({ ok: false, error: "会話IDが指定されていません。" });
        }
        await env.CHAT_DB.prepare("DELETE FROM conversations WHERE id = ? AND google_sub = ?")
            .bind(convId, userClient.sub)
            .run();
        return respondEncrypted({ ok: true, deletedId: convId });
    }

    return respondEncrypted({ ok: false, error: "Unsupported account operation." });
}

async function handleAdminAction(request, requestBody, env, corsHeaders) {
    if (!env.AUTH_SECRET || !env.ADMIN_PASSWORD || !env.CHAT_DB) {
        return jsonResponse({ error: "Admin database or secret is not configured." }, 500, corsHeaders);
    }

    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const sessionCheck = await verifySessionToken(env.AUTH_SECRET, token, "admin");
    if (!sessionCheck.ok) {
        return jsonResponse({ error: "Unauthorized or expired admin session." }, 401, corsHeaders);
    }

    if (typeof requestBody?.iv !== "string" || typeof requestBody?.ciphertext !== "string") {
        return jsonResponse({ error: "Invalid encrypted admin payload." }, 400, corsHeaders);
    }

    const sessionAes = await deriveSessionAesKey(env.AUTH_SECRET, token);
    let decrypted;
    try {
        decrypted = await decryptJson(sessionAes.cryptoKey, requestBody.iv, requestBody.ciphertext);
    } catch {
        return jsonResponse({ error: "Failed to decrypt admin payload." }, 400, corsHeaders);
    }

    await ensureModerationSchema(env.CHAT_DB);
    const op = String(decrypted?.op || "");
    const adminEmail = String(env.ADMIN_EMAIL || ADMIN_EMAIL).trim().toLowerCase();

    const respondEncrypted = async (obj) => {
        const enc = await encryptJson(sessionAes.cryptoKey, obj);
        return jsonResponse({ ok: true, encrypted: true, ...enc }, 200, corsHeaders);
    };

    const loadDashboardBundle = async () => {
        const [usersRes, convCountsRes, modRes, msgRes, appealsRes] = await Promise.all([
            env.CHAT_DB.prepare(
                `SELECT google_sub, email, name, picture, status, request_reason, requested_at, reviewed_at, created_at, updated_at
                 FROM users
                 WHERE LOWER(email) != ?
                 ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END, updated_at DESC
                 LIMIT 120`
            )
                .bind(adminEmail)
                .all(),
            env.CHAT_DB.prepare(`SELECT google_sub, COUNT(*) AS cnt FROM conversations GROUP BY google_sub`).all(),
            env.CHAT_DB.prepare(
                `SELECT * FROM moderation_subjects
                 ORDER BY CASE ban_type WHEN 'perm_ban' THEN 0 WHEN 'freeze' THEN 1 WHEN 'temp_ban' THEN 2 ELSE 3 END, updated_at DESC
                 LIMIT 160`
            ).all(),
            env.CHAT_DB.prepare(
                `SELECT id, created_at, actor_type, google_sub, user_email, user_name, device_id, ip_hash, message_text, intent, flagged, flag_reason, action_taken
                 FROM recent_messages
                 ORDER BY created_at DESC
                 LIMIT 100`
            ).all(),
            env.CHAT_DB.prepare(
                `SELECT * FROM appeals
                 ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END, created_at DESC
                 LIMIT 100`
            ).all(),
        ]);

        const convCountBySub = new Map();
        for (const row of convCountsRes?.results || []) {
            convCountBySub.set(String(row.google_sub || ""), Number(row.cnt || 0));
        }

        const nowMs = Date.now();
        const modByKey = new Map();
        const normalizedMods = [];
        for (const row of modRes?.results || []) {
            const refreshed = await expireTemporaryBanIfNeeded(env.CHAT_DB, row, nowMs);
            const untilMs = refreshed.ban_until ? Date.parse(refreshed.ban_until) : 0;
            const remainingMs =
                refreshed.ban_type === "temp_ban" && Number.isFinite(untilMs) ? Math.max(0, untilMs - nowMs) : 0;
            const formatted = {
                subjectKey: String(refreshed.subject_key || ""),
                subjectType: String(refreshed.subject_type || ""),
                subjectValue: String(refreshed.subject_value || ""),
                label: String(refreshed.label || ""),
                warningCount: Number(refreshed.warning_count || 0),
                spamStage: Number(refreshed.spam_stage || 0),
                banType: String(refreshed.ban_type || "none"),
                stageLabel: formatBanStageLabel(refreshed.ban_type, Number(refreshed.spam_stage || 0)),
                banReason: String(refreshed.ban_reason || ""),
                bannedAt: String(refreshed.banned_at || ""),
                banUntil: String(refreshed.ban_until || ""),
                remainingMs,
                lastIpHash: String(refreshed.last_ip_hash || ""),
                lastDeviceId: String(refreshed.last_device_id || ""),
                lastUserEmail: String(refreshed.last_user_email || ""),
                updatedAt: String(refreshed.updated_at || ""),
            };
            modByKey.set(formatted.subjectKey, formatted);
            normalizedMods.push(formatted);
        }

        const requests = (usersRes?.results || []).map((r) => {
            const base = formatUserRowForClient(r, adminEmail);
            const mod = modByKey.get(`sub:${base.sub}`) || null;
            return {
                ...base,
                conversationCount: convCountBySub.get(base.sub) || 0,
                moderation: mod,
            };
        });

        const recentMessages = (msgRes?.results || []).map((m) => ({
            id: String(m.id || ""),
            createdAt: String(m.created_at || ""),
            actorType: String(m.actor_type || "guest"),
            googleSub: String(m.google_sub || ""),
            userEmail: String(m.user_email || ""),
            userName: String(m.user_name || ""),
            deviceId: String(m.device_id || ""),
            ipHash: String(m.ip_hash || ""),
            messageText: String(m.message_text || ""),
            intent: String(m.intent || "general"),
            flagged: Boolean(m.flagged),
            flagReason: String(m.flag_reason || ""),
            actionTaken: String(m.action_taken || "none"),
        }));

        const appeals = (appealsRes?.results || []).map((a) => ({
            id: String(a.id || ""),
            createdAt: String(a.created_at || ""),
            subjectKey: String(a.subject_key || ""),
            googleSub: String(a.google_sub || ""),
            userEmail: String(a.user_email || ""),
            userName: String(a.user_name || ""),
            deviceId: String(a.device_id || ""),
            ipHash: String(a.ip_hash || ""),
            banType: String(a.ban_type || ""),
            banReason: String(a.ban_reason || ""),
            appealMessage: String(a.appeal_message || ""),
            status: String(a.status || "pending"),
            adminNote: String(a.admin_note || ""),
            reviewedAt: String(a.reviewed_at || ""),
        }));

        const activeModGroups = groupModerationSubjects(
            normalizedMods.filter((m) => (m.banType && m.banType !== "none") || m.warningCount > 0 || m.spamStage > 0)
        );

        return {
            requests,
            recentMessages,
            moderationSubjects: normalizedMods,
            moderationGroups: activeModGroups,
            appeals,
            stats: {
                pendingUsers: requests.filter((u) => u.status === "pending").length,
                pendingAppeals: appeals.filter((a) => a.status === "pending").length,
                activeBans: activeModGroups.filter((m) => m.banType && m.banType !== "none").length,
                flaggedMessages: recentMessages.filter((m) => m.flagged).length,
                recentMessagesCount: recentMessages.length,
            },
        };
    };

    if (op === "admin_dashboard" || op === "admin_list_requests") {
        const bundle = await loadDashboardBundle();
        return respondEncrypted({ ok: true, ...bundle });
    }

    if (op === "admin_review_request") {
        const targetSub = String(decrypted?.targetSub || "").trim();
        const decision = String(decrypted?.decision || "").trim();
        if (!targetSub || !["approved", "rejected", "pending", "wipe_conversations"].includes(decision)) {
            return respondEncrypted({ ok: false, error: "不正な管理操作です。" });
        }
        const targetRow = await env.CHAT_DB.prepare("SELECT email FROM users WHERE google_sub = ?").bind(targetSub).first();
        if (targetRow && String(targetRow.email || "").toLowerCase() === adminEmail) {
            return respondEncrypted({ ok: false, error: "管理者自身のアカウントには実行できません。" });
        }
        const nowIso = new Date().toISOString();
        if (decision === "wipe_conversations") {
            await env.CHAT_DB.prepare("DELETE FROM conversations WHERE google_sub = ?").bind(targetSub).run();
        } else {
            await env.CHAT_DB.prepare(`UPDATE users SET status = ?, reviewed_at = ?, updated_at = ? WHERE google_sub = ?`)
                .bind(decision, nowIso, nowIso, targetSub)
                .run();
        }
        const bundle = await loadDashboardBundle();
        return respondEncrypted({ ok: true, ...bundle });
    }

    if (op === "admin_ban_action") {
        const banOp = String(decrypted?.banOp || "").trim();
        if (!["warn", "temp_ban_10m", "temp_ban_1h", "temp_ban_24h", "perm_ban", "freeze", "unban"].includes(banOp)) {
            return respondEncrypted({ ok: false, error: "不正なBAN操作です。" });
        }
        const googleSub = String(decrypted?.googleSub || "").trim().slice(0, 128);
        const deviceId = sanitizeDeviceId(decrypted?.deviceId);
        const ipHash = String(decrypted?.ipHash || "").trim().slice(0, 40);
        const explicitKey = String(decrypted?.subjectKey || "").trim().slice(0, 140);
        const explicitKeys = Array.isArray(decrypted?.subjectKeys)
            ? decrypted.subjectKeys.map((k) => String(k || "").trim().slice(0, 140)).filter(Boolean)
            : [];
        const email = String(decrypted?.email || "").trim().slice(0, 160);
        const reasonInput = String(decrypted?.reason || "").trim().slice(0, 240);
        const wipeConversations = Boolean(decrypted?.wipeConversations);

        if (email && email.toLowerCase() === adminEmail) {
            return respondEncrypted({ ok: false, error: "管理者アカウント自体はBANできません。" });
        }

        const targets = buildSubjectDescriptors({ sub: googleSub, email, deviceId, ipHash });
        for (const extraKey of [explicitKey, ...explicitKeys]) {
            if (extraKey && !targets.some((t) => t.subjectKey === extraKey)) {
                const parts = extraKey.split(":");
                const pType = parts[0] === "sub" ? "google" : parts[0] === "dev" ? "device" : "ip";
                const pVal = parts.slice(1).join(":");
                if (pVal) {
                    targets.push({ subjectKey: extraKey, subjectType: pType, subjectValue: pVal, label: email || extraKey });
                }
            }
        }
        if (targets.length === 0) {
            return respondEncrypted({ ok: false, error: "対象識別子（アカウント・端末ID・IPハッシュ）が指定されていません。" });
        }

        if (banOp === "unban") {
            await resetModerationForKeys(env.CHAT_DB, {
                subjectKeys: targets.map((t) => t.subjectKey),
                googleSub,
                deviceId,
                ipHash,
            });
            const bundle = await loadDashboardBundle();
            return respondEncrypted({ ok: true, ...bundle });
        }

        if (banOp === "warn") {
            await applyWarningOrFreeze(
                env,
                { sub: googleSub, email, deviceId, ipHash, isAdmin: false },
                reasonInput || "管理者による警告発行"
            );
        } else {
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            const existingRows = await readModerationRows(
                env.CHAT_DB,
                targets.map((t) => t.subjectKey)
            );
            const existingByKey = new Map(existingRows.map((r) => [r.subject_key, r]));
            let banType = "freeze";
            let banUntil = "";
            let spamStageDelta = 0;
            let defaultReason = "管理者による凍結・制限";

            if (banOp === "temp_ban_10m") {
                banType = "temp_ban";
                banUntil = new Date(nowMs + SPAM_BAN_DURATIONS_MS[0]).toISOString();
                spamStageDelta = 1;
                defaultReason = "管理者による10分間の一時BAN";
            } else if (banOp === "temp_ban_1h") {
                banType = "temp_ban";
                banUntil = new Date(nowMs + SPAM_BAN_DURATIONS_MS[1]).toISOString();
                spamStageDelta = 2;
                defaultReason = "管理者による1時間の一時BAN";
            } else if (banOp === "temp_ban_24h") {
                banType = "temp_ban";
                banUntil = new Date(nowMs + SPAM_BAN_DURATIONS_MS[2]).toISOString();
                spamStageDelta = 3;
                defaultReason = "管理者による24時間の一時BAN";
            } else if (banOp === "perm_ban") {
                banType = "perm_ban";
                banUntil = "";
                spamStageDelta = 4;
                defaultReason = "管理者による永久BAN（悪い子リスト封印）";
            } else if (banOp === "freeze") {
                banType = "freeze";
                banUntil = "";
                defaultReason = "管理者によるアカウント・端末凍結（閲覧専用）";
            }

            for (const desc of targets) {
                const prev = existingByKey.get(desc.subjectKey);
                await upsertModerationRow(env.CHAT_DB, {
                    subject_key: desc.subjectKey,
                    subject_type: desc.subjectType,
                    subject_value: desc.subjectValue,
                    label: desc.label,
                    warning_count: Number(prev?.warning_count || (banType === "freeze" ? WARNING_FREEZE_THRESHOLD : 0)),
                    spam_stage: Math.max(spamStageDelta, Number(prev?.spam_stage || 0)),
                    ban_type: banType,
                    ban_reason: reasonInput || defaultReason,
                    banned_at: nowIso,
                    ban_until: banUntil,
                    last_ip_hash: ipHash || String(prev?.last_ip_hash || ""),
                    last_device_id: deviceId || String(prev?.last_device_id || ""),
                    last_user_email: email || String(prev?.last_user_email || ""),
                    updated_at: nowIso,
                });
            }
        }

        if (wipeConversations && googleSub) {
            await env.CHAT_DB.prepare("DELETE FROM conversations WHERE google_sub = ?").bind(googleSub).run();
        }

        const bundle = await loadDashboardBundle();
        return respondEncrypted({ ok: true, ...bundle });
    }

    if (op === "admin_review_appeal") {
        const appealId = String(decrypted?.appealId || "").trim();
        const decision = String(decrypted?.decision || "").trim();
        const adminNote = String(decrypted?.adminNote || "").trim().slice(0, 240);
        if (!appealId || !["approved", "rejected"].includes(decision)) {
            return respondEncrypted({ ok: false, error: "不正な復活申請操作です。" });
        }
        const appealRow = await env.CHAT_DB.prepare("SELECT * FROM appeals WHERE id = ?").bind(appealId).first();
        if (!appealRow) {
            return respondEncrypted({ ok: false, error: "対象の復活申請が見つかりません。" });
        }
        const nowIso = new Date().toISOString();
        await env.CHAT_DB.prepare(`UPDATE appeals SET status = ?, admin_note = ?, reviewed_at = ? WHERE id = ?`)
            .bind(decision, adminNote, nowIso, appealId)
            .run();

        if (decision === "approved") {
            await resetModerationForKeys(env.CHAT_DB, {
                subjectKeys: [String(appealRow.subject_key || "")],
                googleSub: String(appealRow.google_sub || ""),
                deviceId: String(appealRow.device_id || ""),
                ipHash: String(appealRow.ip_hash || ""),
            });
        }

        const bundle = await loadDashboardBundle();
        return respondEncrypted({ ok: true, ...bundle });
    }

    if (op === "admin_clear_logs") {
        const logId = String(decrypted?.id || "").trim();
        const mode = String(decrypted?.mode || "clean").trim();
        if (logId) {
            await env.CHAT_DB.prepare("DELETE FROM recent_messages WHERE id = ?").bind(logId).run();
        } else if (mode === "flagged") {
            await env.CHAT_DB.prepare("DELETE FROM recent_messages WHERE flagged = 1").run();
        } else if (mode === "all") {
            await env.CHAT_DB.prepare("DELETE FROM recent_messages").run();
        } else {
            await env.CHAT_DB.prepare("DELETE FROM recent_messages WHERE flagged = 0").run();
        }
        const bundle = await loadDashboardBundle();
        return respondEncrypted({ ok: true, ...bundle });
    }

    if (op === "admin_clear_appeals") {
        const appealId = String(decrypted?.id || "").trim();
        const mode = String(decrypted?.mode || "resolved").trim();
        if (appealId) {
            await env.CHAT_DB.prepare("DELETE FROM appeals WHERE id = ?").bind(appealId).run();
        } else if (mode === "all") {
            await env.CHAT_DB.prepare("DELETE FROM appeals").run();
        } else {
            await env.CHAT_DB.prepare("DELETE FROM appeals WHERE status != 'pending'").run();
        }
        const bundle = await loadDashboardBundle();
        return respondEncrypted({ ok: true, ...bundle });
    }

    return respondEncrypted({ ok: false, error: "Unsupported admin operation." });
}

function isAllowedAdminOrigin(requestOrigin, adminOrigins) {
    if (!requestOrigin) return false;
    if (adminOrigins.includes(requestOrigin)) return true;
    return /^https:\/\/[a-z0-9-]{4,40}\.christmas-santa-chat-management\.pages\.dev$/.test(requestOrigin);
}

export default {
    async fetch(request, env, ctx) {
        const chatOrigins = parseOriginList(env.ALLOWED_ORIGIN);
        const adminOrigins = parseOriginList(env.ADMIN_ALLOWED_ORIGIN, [DEFAULT_ADMIN_ALLOWED_ORIGIN]);

        const requestOrigin = normalizeOrigin(request.headers.get("Origin"));
        const isChatOrigin = Boolean(requestOrigin && chatOrigins.includes(requestOrigin));
        const isAdminOrigin = isAllowedAdminOrigin(requestOrigin, adminOrigins);

        if (!isChatOrigin && !isAdminOrigin) {
            return jsonResponse({ error: "Forbidden origin." }, 403);
        }

        const corsHeaders = buildCorsHeaders(requestOrigin);

        if (request.method === "OPTIONS") {
            return new Response(null, { status: 204, headers: corsHeaders });
        }

        if (request.method !== "POST") {
            return jsonResponse({ error: "Method not allowed." }, 405, corsHeaders);
        }

        try {
            const body = await request.json();
            const action = body?.action;
            if (action === "admin_unlock" || action === "admin") {
                if (!isAdminOrigin) {
                    return jsonResponse({ error: "Admin operations require the admin console origin." }, 403, corsHeaders);
                }
                if (action === "admin_unlock") {
                    return await handleAdminUnlock(request, body, env, corsHeaders);
                }
                return await handleAdminAction(request, body, env, corsHeaders);
            }
            if (action !== "unlock" && action !== "chat" && action !== "account") {
                return jsonResponse({ error: "Invalid action." }, 400, corsHeaders);
            }
            if (!isChatOrigin) {
                return jsonResponse({ error: "Chat operations require the chat site origin." }, 403, corsHeaders);
            }
            if (action === "unlock") {
                return await handleUnlock(request, body, env, corsHeaders);
            }
            if (action === "account") {
                return await handleAccountAction(request, body, env, corsHeaders);
            }
            return await handleChat(request, body, env, ctx, corsHeaders);
        } catch (error) {
            const message = error instanceof Error ? error.message : "Unknown error";
            console.error(JSON.stringify({ event: "worker_error", message }));
            return jsonResponse({ error: "Bad request or internal error." }, 400, corsHeaders);
        }
    },
};
