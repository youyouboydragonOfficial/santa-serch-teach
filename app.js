(() => {
    "use strict";

    // =========================================================================
    // 接続先設定（APIキー・システムプロンプトは worker.js に完全隔離）
    // =========================================================================
    const WORKER_URL = "https://santa-chat-proxy.t57181150-c2d.workers.dev";
    const MAX_INPUT_LENGTH = 200;
    const MAX_HISTORY_MESSAGES = 12; // API文脈送信用の直近6往復（ユーザー送信回数自体は無制限）
    const HKDF_INFO = "santa-vault-unlock-v1";

    // =========================================================================
    // メモリ内状態のみ保持（ブラウザ永続保存・Cookie 未使用）
    // =========================================================================
    let chatHistory = [];
    let authSession = {
        token: null,
        aesKey: null,
    };
    let isUnlocking = false;
    let isSending = false;

    // 認証ゲート要素
    const polarShell = document.getElementById("polar-shell");
    const authGate = document.getElementById("auth-gate");
    const unlockForm = document.getElementById("unlock-form");
    const passwordInput = document.getElementById("vault-password");
    const togglePasswordBtn = document.getElementById("toggle-password");
    const unlockButton = document.getElementById("unlock-button");
    const authError = document.getElementById("auth-error");
    const chatMount = document.getElementById("chat-mount");
    const countdownBadge = document.getElementById("christmas-countdown-badge");

    // 動的チャットUI参照（認証後に構築）
    let chatRefs = null;

    // =========================================================================
    // 0. クリスマスカウントダウン算出
    // =========================================================================
    function getChristmasCountdownParts() {
        const now = new Date();
        const year = now.getFullYear();
        const todayStart = new Date(year, now.getMonth(), now.getDate());
        const eve = new Date(year, 11, 24);
        const xmas = new Date(year, 11, 25);

        if (todayStart.getTime() === eve.getTime()) {
            return { main: "今夜はクリスマスイブ！サンタ出動準備中", suffix: " • 北極指令室" };
        }
        if (todayStart.getTime() === xmas.getTime()) {
            return { main: "メリークリスマス！サンタさん配達中", suffix: " • 北極指令室" };
        }

        const nextEve = todayStart > xmas ? new Date(year + 1, 11, 24) : eve;
        const daysLeft = Math.round((nextEve.getTime() - todayStart.getTime()) / 86_400_000);
        return { main: `クリスマスイブまであと ${daysLeft} 日`, suffix: " • 北極指令室" };
    }

    function getChristmasStatusLabel() {
        const parts = getChristmasCountdownParts();
        return `${parts.main}${parts.suffix}`;
    }

    // =========================================================================
    // 1. 60fps 聖夜の雪結晶・金粉・空飛ぶサンタそり＆トナカイ Canvas
    // =========================================================================
    function initWinterCanvas() {
        const canvas = document.getElementById("winter-canvas");
        if (!canvas) return;
        const ctx = canvas.getContext("2d", { alpha: true });
        if (!ctx) return;

        const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        let width = 0;
        let height = 0;
        let dpr = 1;
        let particles = [];
        let sleighTrail = [];
        let rafId = 0;
        let lastTime = performance.now();

        const sleighState = {
            active: true,
            x: -220,
            baseY: 110,
            speed: 88,
            cooldown: 0,
            phase: 0,
        };

        function createParticle(randomY) {
            const roll = Math.random();
            // 0: 遠景ボケ光粒, 1: 中景雪粒, 2: 近景6角雪結晶, 3: 魔法の金粉
            const kind = roll < 0.34 ? 0 : roll < 0.72 ? 1 : roll < 0.88 ? 2 : 3;
            const radius =
                kind === 0
                    ? 1.3 + Math.random() * 1.9
                    : kind === 1
                    ? 1.7 + Math.random() * 2.1
                    : kind === 2
                    ? 4.2 + Math.random() * 3.8
                    : 1.5 + Math.random() * 2.1;

            return {
                kind,
                x: Math.random() * width,
                y: randomY ? Math.random() * height : -18 - Math.random() * 45,
                radius,
                speedY:
                    kind === 0
                        ? 13 + Math.random() * 15
                        : kind === 1
                        ? 24 + Math.random() * 22
                        : kind === 2
                        ? 34 + Math.random() * 22
                        : 18 + Math.random() * 16,
                driftAmp: kind === 2 ? 22 : kind === 3 ? 28 : 13,
                driftFreq: 0.45 + Math.random() * 0.75,
                phase: Math.random() * Math.PI * 2,
                rot: Math.random() * Math.PI * 2,
                rotSpeed: (Math.random() - 0.5) * 0.9,
                alpha:
                    kind === 0
                        ? 0.18 + Math.random() * 0.24
                        : kind === 1
                        ? 0.38 + Math.random() * 0.34
                        : kind === 2
                        ? 0.32 + Math.random() * 0.34
                        : 0.28 + Math.random() * 0.38,
            };
        }

        function drawCrystalFlake(x, y, r, rot, alpha) {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(rot);
            ctx.strokeStyle = `rgba(235, 246, 255, ${alpha})`;
            ctx.lineWidth = Math.max(0.8, r * 0.17);
            ctx.lineCap = "round";

            for (let i = 0; i < 3; i += 1) {
                const angle = (Math.PI / 3) * i;
                const dx = Math.cos(angle) * r;
                const dy = Math.sin(angle) * r;
                ctx.beginPath();
                ctx.moveTo(-dx, -dy);
                ctx.lineTo(dx, dy);
                ctx.stroke();
            }
            ctx.restore();
        }

        function drawSantaSleigh(x, y, scale) {
            ctx.save();
            ctx.translate(x, y);
            ctx.scale(scale, scale);

            // ソリ本体シルエット（深い夜空に映えるシャンパンゴールド縁取り）
            ctx.fillStyle = "rgba(8, 18, 42, 0.92)";
            ctx.strokeStyle = "rgba(253, 230, 138, 0.65)";
            ctx.lineWidth = 1.1;

            // ソリランナー
            ctx.beginPath();
            ctx.moveTo(-42, 12);
            ctx.quadraticCurveTo(-24, 15, -4, 12);
            ctx.quadraticCurveTo(4, 11, 7, 5);
            ctx.stroke();

            // ソリの荷台＋プレゼント袋＋サンタ帽
            ctx.beginPath();
            ctx.moveTo(-38, 9);
            ctx.lineTo(-42, -5);
            ctx.quadraticCurveTo(-30, -14, -22, -4);
            ctx.lineTo(-10, -4);
            ctx.quadraticCurveTo(-5, 2, -2, 9);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();

            // サンタのシルエット
            ctx.beginPath();
            ctx.arc(-18, -11, 4.4, 0, Math.PI * 2);
            ctx.fill();
            // サンタ帽のポンポン
            ctx.fillStyle = "#fde68a";
            ctx.beginPath();
            ctx.arc(-24, -15, 1.8, 0, Math.PI * 2);
            ctx.fill();

            // 手綱（トナカイへ）
            ctx.strokeStyle = "rgba(232, 201, 135, 0.45)";
            ctx.lineWidth = 0.8;
            ctx.beginPath();
            ctx.moveTo(-8, -3);
            ctx.quadraticCurveTo(18, 2, 48, -4);
            ctx.stroke();

            // 2頭のトナカイ（先頭は赤い鼻ルドルフ）
            const reindeerOffsets = [
                { ox: 26, oy: 1, lead: false },
                { ox: 52, oy: -4, lead: true },
            ];
            for (const r of reindeerOffsets) {
                ctx.save();
                ctx.translate(r.ox, r.oy);
                ctx.fillStyle = "rgba(12, 24, 52, 0.94)";
                ctx.strokeStyle = "rgba(253, 230, 138, 0.55)";
                ctx.lineWidth = 0.9;
                // 胴体と首・頭
                ctx.beginPath();
                ctx.ellipse(0, 0, 8, 4.2, -0.1, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
                ctx.beginPath();
                ctx.moveTo(5, -2);
                ctx.lineTo(10, -8);
                ctx.lineTo(14, -7);
                ctx.lineTo(11, -3);
                ctx.closePath();
                ctx.fill();
                // 角
                ctx.beginPath();
                ctx.moveTo(9, -8);
                ctx.lineTo(7, -14);
                ctx.moveTo(8, -11);
                ctx.lineTo(11, -13);
                ctx.stroke();
                // 躍動する脚
                ctx.beginPath();
                ctx.moveTo(-5, 3);
                ctx.lineTo(-9, 9);
                ctx.moveTo(4, 3);
                ctx.lineTo(9, 8);
                ctx.stroke();
                // ルドルフの赤い鼻
                if (r.lead) {
                    ctx.fillStyle = "#fb7185";
                    ctx.shadowColor = "#f43f5e";
                    ctx.shadowBlur = 10;
                    ctx.beginPath();
                    ctx.arc(14.5, -7, 2.2, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.shadowBlur = 0;
                }
                ctx.restore();
            }

            ctx.restore();
        }

        function resizeCanvas() {
            dpr = Math.min(window.devicePixelRatio || 1, 2);
            width = window.innerWidth;
            height = window.innerHeight;
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            const targetCount = Math.min(105, Math.max(52, Math.floor((width * height) / 14500)));
            particles = Array.from({ length: targetCount }, () => createParticle(true));
            sleighState.baseY = Math.max(66, height * 0.14);
            if (reduceMotion) {
                sleighState.x = Math.min(width * 0.24, 240);
            }
        }

        function drawFrame(now) {
            const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
            lastTime = now;

            ctx.clearRect(0, 0, width, height);

            // 雪結晶＆魔法の金粉
            for (let i = 0; i < particles.length; i += 1) {
                const p = particles[i];
                if (!reduceMotion) {
                    p.y += p.speedY * dt;
                    p.phase += p.driftFreq * dt;
                    p.x += Math.sin(p.phase) * p.driftAmp * dt;
                    p.rot += p.rotSpeed * dt;
                }

                if (p.y > height + 20) {
                    particles[i] = createParticle(false);
                    continue;
                }
                if (p.x < -24) p.x = width + 20;
                if (p.x > width + 24) p.x = -20;

                if (p.kind === 2) {
                    drawCrystalFlake(p.x, p.y, p.radius, p.rot, p.alpha);
                } else if (p.kind === 3 || p.kind === 0) {
                    const grad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.radius * 2.2);
                    const rgb = p.kind === 3 ? "253, 224, 138" : "220, 240, 255";
                    grad.addColorStop(0, `rgba(${rgb}, ${p.alpha})`);
                    grad.addColorStop(0.55, `rgba(${rgb}, ${p.alpha * 0.36})`);
                    grad.addColorStop(1, `rgba(${rgb}, 0)`);
                    ctx.fillStyle = grad;
                    ctx.beginPath();
                    ctx.arc(p.x, p.y, p.radius * 2.2, 0, Math.PI * 2);
                    ctx.fill();
                } else {
                    ctx.fillStyle = `rgba(244, 249, 255, ${p.alpha})`;
                    ctx.beginPath();
                    ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
                    ctx.fill();
                }
            }

            // 空飛ぶサンタそり＆魔法の軌跡
            if (!reduceMotion) {
                if (sleighState.active) {
                    sleighState.x += sleighState.speed * dt;
                    sleighState.phase += dt * 1.4;
                    const sy = sleighState.baseY + Math.sin(sleighState.phase) * 14;

                    if (Math.random() < 0.72) {
                        sleighTrail.push({
                            x: sleighState.x - 36,
                            y: sy + 6 + (Math.random() - 0.5) * 8,
                            r: 1.4 + Math.random() * 2.2,
                            life: 1.0,
                        });
                    }

                    for (let i = sleighTrail.length - 1; i >= 0; i -= 1) {
                        const t = sleighTrail[i];
                        t.life -= dt * 0.9;
                        if (t.life <= 0) {
                            sleighTrail.splice(i, 1);
                            continue;
                        }
                        ctx.fillStyle = `rgba(253, 224, 138, ${t.life * 0.68})`;
                        ctx.beginPath();
                        ctx.arc(t.x, t.y, t.r * t.life, 0, Math.PI * 2);
                        ctx.fill();
                    }

                    drawSantaSleigh(sleighState.x, sy, width < 640 ? 0.78 : 1.02);

                    if (sleighState.x > width + 160) {
                        sleighState.active = false;
                        sleighState.cooldown = 3.5;
                    }
                } else {
                    sleighTrail = [];
                    sleighState.cooldown -= dt;
                    if (sleighState.cooldown <= 0) {
                        sleighState.active = true;
                        sleighState.x = -160;
                        sleighState.baseY = Math.max(60, Math.min(height * 0.22, 165));
                    }
                }
            } else {
                drawSantaSleigh(sleighState.x, sleighState.baseY, width < 640 ? 0.78 : 1.0);
            }

            if (!reduceMotion && !document.hidden) {
                rafId = requestAnimationFrame(drawFrame);
            }
        }

        function handleVisibility() {
            if (document.hidden) {
                if (rafId) cancelAnimationFrame(rafId);
                rafId = 0;
            } else if (!reduceMotion && !rafId) {
                lastTime = performance.now();
                rafId = requestAnimationFrame(drawFrame);
            }
        }

        resizeCanvas();
        window.addEventListener("resize", resizeCanvas, { passive: true });
        document.addEventListener("visibilitychange", handleVisibility);

        if (reduceMotion) {
            drawFrame(performance.now());
        } else {
            rafId = requestAnimationFrame(drawFrame);
        }
    }

    // =========================================================================
    // 2. Web Crypto（HKDF-SHA256 + AES-256-GCM）暗号化・復号ユーティリティ
    // =========================================================================
    const textEncoder = new TextEncoder();
    const textDecoder = new TextDecoder();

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

    async function deriveUnlockAesKey(password, saltBytes) {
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
                info: textEncoder.encode(HKDF_INFO),
            },
            keyMaterial,
            { name: "AES-GCM", length: 256 },
            false,
            ["decrypt"]
        );
    }

    async function importSessionAesKey(rawKeyBase64) {
        return crypto.subtle.importKey(
            "raw",
            base64ToBytes(rawKeyBase64),
            { name: "AES-GCM" },
            false,
            ["encrypt", "decrypt"]
        );
    }

    async function encryptJsonPayload(aesKey, payloadObj) {
        const iv = new Uint8Array(12);
        crypto.getRandomValues(iv);
        const encoded = textEncoder.encode(JSON.stringify(payloadObj));
        const cipherBuffer = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv },
            aesKey,
            encoded
        );
        return {
            iv: bytesToBase64(iv),
            ciphertext: bytesToBase64(new Uint8Array(cipherBuffer)),
        };
    }

    async function decryptJsonPayload(aesKey, ivBase64, ciphertextBase64) {
        const iv = base64ToBytes(ivBase64);
        const ciphertext = base64ToBytes(ciphertextBase64);
        const plainBuffer = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv },
            aesKey,
            ciphertext
        );
        return JSON.parse(textDecoder.decode(plainBuffer));
    }

    // =========================================================================
    // 3. JS事前判定関数 analyzeGiftRequest(text)
    // =========================================================================
    function matchKeyword(normalized, keyword) {
        const kw = keyword.toLowerCase();
        // 短めのASCII単語は英単語の部分一致誤爆を防ぐため境界判定
        if (/^[a-z0-9\s]+$/.test(kw) && kw.length <= 4) {
            const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            return new RegExp(`(^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i").test(normalized);
        }
        return normalized.includes(kw);
    }

    function analyzeGiftRequest(text) {
        const normalized = String(text || "").normalize("NFKC").toLowerCase();

        const categories = [
            {
                category: "スマートフォン",
                priceTier: "高額（数万〜十数万円）",
                difficulty: "精密機器・通信契約が必要で調達ハードルが高い",
                keywords: [
                    "iphone", "pixel", "galaxy", "xperia", "aquos", "oppo", "xiaomi",
                    "スマホ", "スマートフォン", "携帯電話", "smartphone", "mobile phone",
                ],
            },
            {
                category: "ゲーム機",
                priceTier: "高額（数万円）",
                difficulty: "人気が高く在庫確保・調達コストのハードルが高い",
                keywords: [
                    "switch", "スイッチ", "ps5", "ps4", "playstation", "プレステ",
                    "xbox", "steam deck", "ゲーム機", "ニンテンドー", "nintendo", "game console",
                ],
            },
            {
                category: "高価な電子機器",
                priceTier: "高額（数万〜数十万円）",
                difficulty: "精密でソリの積載や調達コストが高い",
                keywords: [
                    "パソコン", "ノートpc", "macbook", "ipad", "タブレット", "カメラ",
                    "一眼レフ", "ドローン", "apple watch", "スマートウォッチ", "airpods",
                    "ヘッドホン", "pc", "vr", "laptop", "tablet", "drone", "camera", "headset",
                ],
            },
            {
                category: "一般的なおもちゃ",
                priceTier: "標準価格帯（数千円）",
                difficulty: "北極のエルフが調達しやすくバランスが良い",
                keywords: [
                    "ぬいぐるみ", "レゴ", "lego", "ブロック", "プラレール", "トミカ",
                    "人形", "リカちゃん", "シルバニア", "ボードゲーム", "ラジコン",
                    "おもちゃ", "玩具", "パズル", "フィギュア", "plush", "toy", "board game", "doll",
                ],
            },
            {
                category: "比較的安価なプレゼント",
                priceTier: "手頃（数百〜千円台）",
                difficulty: "ソリにも載せやすく用意できる可能性が高い",
                keywords: [
                    "お菓子", "チョコ", "クッキー", "絵本", "図鑑", "文庫本", "単行本",
                    "漫画本", "マンガ", "漫画", "文房具", "シール", "トレカ", "靴下",
                    "キーホルダー", "ハンカチ", "マグカップ", "book", "candy",
                    "snack", "snacks", "stickers", "socks", "keychain", "stationery",
                ],
                patterns: [
                    { label: "本", regex: /(?:^|[をがはもとのに、。\s「『])本(?:[をがはもとのにや、。！？」』\s]|$)/ },
                    { label: "カード", regex: /^(?!.*(?:クレジット|マイナンバー|キャッシュ)).*カード/ },
                ],
            },
        ];

        for (const rule of categories) {
            const hits = rule.keywords.filter((kw) => matchKeyword(normalized, kw));
            if (Array.isArray(rule.patterns)) {
                for (const pat of rule.patterns) {
                    if (pat.regex.test(normalized)) {
                        hits.push(pat.label);
                    }
                }
            }
            if (hits.length > 0) {
                return {
                    category: rule.category,
                    priceTier: rule.priceTier,
                    difficulty: rule.difficulty,
                    matchedKeywords: hits.slice(0, 5),
                };
            }
        }

        return {
            category: "一般質問",
            priceTier: "該当なし",
            difficulty: "質問・案内リクエスト",
            matchedKeywords: [],
        };
    }

    // =========================================================================
    // 4. API停止・上限到達時のエルフ自然フォールバック応答
    // =========================================================================
    function buildElfFallbackReply(userQuery, judgment) {
        const text = String(userQuery || "").trim();
        const isJapanese = /[ぁ-んァ-ン一-龥]/.test(text);

        if (!isJapanese && /[a-zA-Z]/.test(text)) {
            const lower = text.toLowerCase();
            if (/(thank|thx)/i.test(lower)) {
                return "You're very welcome! Our North Pole relay is running on backup starlight right now, so feel free to ask anything else about Santa or Christmas.";
            }
            if (/(enter|chimney|door|house)/i.test(lower)) {
                return "Santa always enters homes using special Christmas magic! Even when our live search relay is resting for a moment, that gentle holiday magic is always ready.";
            }
            switch (judgment.category) {
                case "スマートフォン":
                    return "Our logistics elves checked the current market range for smartphones (often several hundred to over a thousand dollars, plus carrier contracts). Because of the high cost and activation rules, Santa may not be able to prepare a phone directly.";
                case "ゲーム機":
                    return "The elves checked game console pricing and demand—they usually run hundreds of dollars and stock moves quickly, so Santa may find it tough to secure one due to procurement costs.";
                case "高価な電子機器":
                    return "Precision electronics like computers, tablets, or drones carry high market prices and delicate sleigh-loading requirements, so Santa may not be able to prepare something that costly.";
                case "一般的なおもちゃ":
                    return "Our elves checked standard toys—they usually fall in a balanced price range and fit nicely on the sleigh, so there is a great chance Santa can prepare one for you!";
                case "比較的安価なプレゼント":
                    return "Books, treats, stationery, and small keepsakes are very affordable and easy to pack onto the sleigh, so Santa is very likely able to bring something like that!";
                default:
                    return "Our live North Pole search link is briefly busy with holiday traffic, but the elves are still here! Feel free to ask about Santa's sleigh route, NORAD tracking, reindeer, or gift ideas.";
            }
        }

        const trimmed = text.replace(/\s+/g, "");
        if (trimmed.length <= 1) {
            return "それはサンタさんのことではないようです。私たちはクリスマスの魔法に関することにしか集中できません。サンタさんに関する質問をしてくださいね。";
        }

        if (/ありがとう|ありがと|感謝/.test(text)) {
            return "どういたしまして！現在、北極の検索回線が少し混み合っていますが、エルフはすぐそばにいます。他に何かお手伝いできることはありますか？";
        }

        if (/さようなら|バイバイ|またね|これで終わり|おしまい/.test(text)) {
            return "またいつでも北極回線を呼んでくださいね。あなたに温かく素敵なクリスマスが訪れますように！";
        }

        if (/(家|部屋|建物).*(入|はい)|煙突|カギ|鍵/.test(text)) {
            return "サンタさんは「クリスマスの特別な魔法」を使ってお家に入ります。物理的にこじ開けたりすることはなく、そっと温かい魔法の力でプレゼントを届けてくれますよ。";
        }

        switch (judgment.category) {
            case "スマートフォン":
                return "現在、北極の検索回線が混み合っているためエルフの記録からご案内しますね。スマートフォンは通常数万〜十数万円ほどと高額なうえに精密機器で通信契約も必要なため、調達コストや手続きの都合上、サンタさんがそのまま用意するのは難しい可能性があります。";
            case "ゲーム機":
                return "ただいま北極の検索回線が混み合っていますが、エルフの調達記録によるとゲーム機は数万円台の高額商品で人気も集中しやすく、在庫確保や調達コストのハードルが高いため、サンタさんが用意できない場合もあります。";
            case "高価な電子機器":
                return "現在、検索回線が少し混雑していますが、パソコンやタブレットなどの電子機器は数万〜数十万円と非常に高価で繊細なため、ソリの積載や調達コストの面からサンタさんが用意できない可能性があります。";
            case "一般的なおもちゃ":
                return "現在、検索回線が混み合っていますが、エルフの在庫調査ではぬいぐるみやブロックなどのおもちゃは標準的な価格帯（数千円ほど）でサイズ感も良く、北極のサプライヤーから調達してソリに載せられる可能性が高いですよ！";
            case "比較的安価なプレゼント":
                return "ただいま検索回線が混み合っていますが、お菓子や本・文房具などの手頃なプレゼント（数百〜千円台）は調達しやすくソリのスペースにも収まりやすいため、サンタさんが用意できる可能性がとても高いです！";
            default:
                if (/サンタ|トナカイ|ソリ|北極|クリスマス|norad|フライト|プレゼント|エルフ/.test(text.toLowerCase())) {
                    return "ただいま北極の最新検索回線が混み合っているため、エルフの控え室から直接お答えしています。NORADの追跡情報やトナカイのこと、気になるプレゼントの相談などがあれば、続けてお尋ねくださいね。";
                }
                return "それはサンタさんのことではないようです。私たちはクリスマスの魔法に関することにしか集中できません。サンタさんに関する質問をしてくださいね。";
        }
    }

    // =========================================================================
    // 5. 安全なDOM構築ヘルパー（textContent ベースの純粋DOM生成）
    // =========================================================================
    function createSvgElement(tag, attrs) {
        const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
        for (const [k, v] of Object.entries(attrs)) {
            el.setAttribute(k, v);
        }
        return el;
    }

    function buildNorthStarSvg() {
        const svg = createSvgElement("svg", { viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true" });
        const path = createSvgElement("path", {
            d: "M12 2L14.1 9.9L22 12L14.1 14.1L12 22L9.9 14.1L2 12L9.9 9.9L12 2Z",
            fill: "#FDE68A",
        });
        svg.appendChild(path);
        return svg;
    }

    function buildSantaBadgeSvg() {
        const svg = createSvgElement("svg", { viewBox: "0 0 32 32", fill: "none", "aria-hidden": "true" });
        // サンタの帽子シルエット
        svg.appendChild(
            createSvgElement("path", {
                d: "M7 21 C8 12 15 7 24 10 C22 13 23 16 25 18 L24 21 Z",
                fill: "#E11D48",
            })
        );
        svg.appendChild(createSvgElement("circle", { cx: "25.5", cy: "11", r: "2.8", fill: "#FFFDF7" }));
        svg.appendChild(createSvgElement("rect", { x: "6", y: "19.5", width: "20", height: "4.8", rx: "2.4", fill: "#FFFDF7" }));
        svg.appendChild(
            createSvgElement("path", {
                d: "M16 25.2 L16.9 27.6 L19.4 28.5 L16.9 29.4 L16 31.8 L15.1 29.4 L12.6 28.5 L15.1 27.6 Z",
                fill: "#FDE68A",
            })
        );
        return svg;
    }

    function buildElfBadgeSvg() {
        const svg = createSvgElement("svg", { viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true" });
        // エルフのトンガリ帽子＆ゴールドベル
        svg.appendChild(
            createSvgElement("path", {
                d: "M5 17 C7 9 13 5 19 7 C17 11 18 14 19 17 Z",
                fill: "#10B981",
            })
        );
        svg.appendChild(createSvgElement("rect", { x: "4.5", y: "16.5", width: "15", height: "3.2", rx: "1.6", fill: "#FDE68A" }));
        svg.appendChild(createSvgElement("circle", { cx: "19.5", cy: "7.5", r: "2.1", fill: "#FDE68A" }));
        return svg;
    }

    function buildLockIconSvg() {
        const svg = createSvgElement("svg", {
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "2",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "aria-hidden": "true",
        });
        svg.appendChild(createSvgElement("rect", { x: "4", y: "11", width: "16", height: "10", rx: "2" }));
        svg.appendChild(createSvgElement("path", { d: "M8 11V7a4 4 0 0 1 8 0v4" }));
        return svg;
    }

    function buildSendIconSvg() {
        const svg = createSvgElement("svg", {
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "2",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            "aria-hidden": "true",
        });
        svg.appendChild(createSvgElement("path", { d: "M22 2L11 13" }));
        svg.appendChild(createSvgElement("path", { d: "M22 2L15 22L11 13L2 9L22 2Z" }));
        return svg;
    }

    function appendMessageBubble(text, sender, meta = {}) {
        if (!chatRefs) return;

        const row = document.createElement("div");
        row.className = `msg-row ${sender === "user" ? "msg-row--user" : "msg-row--bot"}`;

        const bubble = document.createElement("div");
        bubble.className = "msg-bubble";

        if (sender === "bot") {
            const header = document.createElement("div");
            header.className = "msg-header";

            const senderLabel = document.createElement("div");
            senderLabel.className = "msg-sender";

            const iconBox = document.createElement("span");
            iconBox.className = "msg-sender__icon";
            iconBox.appendChild(buildElfBadgeSvg());

            const nameSpan = document.createElement("span");
            nameSpan.textContent = "北極案内エルフ";

            senderLabel.appendChild(iconBox);
            senderLabel.appendChild(nameSpan);
            header.appendChild(senderLabel);

            if (meta.badge) {
                const tag = document.createElement("span");
                tag.className = meta.isFallback ? "msg-tag msg-tag--fallback" : "msg-tag";
                tag.textContent = meta.badge;
                header.appendChild(tag);
            }

            bubble.appendChild(header);
        }

        const body = document.createElement("p");
        body.className = "msg-body";
        // XSS防止：安全な textContent のみを使用
        body.textContent = text;
        bubble.appendChild(body);

        row.appendChild(bubble);
        chatRefs.messages.appendChild(row);
        row.scrollIntoView({ behavior: "smooth", block: "end" });
    }

    function createThinkingElement() {
        const row = document.createElement("div");
        row.className = "msg-row msg-row--bot";
        row.setAttribute("role", "status");
        row.setAttribute("aria-live", "polite");

        const bubble = document.createElement("div");
        bubble.className = "thinking-bubble";

        const compass = document.createElement("div");
        compass.className = "polar-compass";
        compass.setAttribute("aria-hidden", "true");

        const outer = document.createElement("div");
        outer.className = "polar-compass__outer";
        const inner = document.createElement("div");
        inner.className = "polar-compass__inner";
        const orbit = document.createElement("div");
        orbit.className = "polar-compass__orbit";

        const core = buildNorthStarSvg();
        core.setAttribute("class", "polar-compass__core");

        compass.appendChild(outer);
        compass.appendChild(inner);
        compass.appendChild(orbit);
        compass.appendChild(core);

        const copy = document.createElement("div");
        copy.className = "thinking-copy";

        const title = document.createElement("div");
        title.className = "thinking-copy__title";
        title.textContent = "北極のエルフが最新情報を確認中です...";

        const sub = document.createElement("div");
        sub.className = "thinking-copy__sub";

        const subText = document.createElement("span");
        subText.textContent = "市場相場・聖夜ソリルート照合中";

        const dots = document.createElement("span");
        dots.className = "aurora-dots";
        dots.setAttribute("aria-hidden", "true");
        dots.appendChild(document.createElement("span"));
        dots.appendChild(document.createElement("span"));
        dots.appendChild(document.createElement("span"));

        sub.appendChild(subText);
        sub.appendChild(dots);

        copy.appendChild(title);
        copy.appendChild(sub);

        bubble.appendChild(compass);
        bubble.appendChild(copy);
        row.appendChild(bubble);

        return row;
    }

    function updateCounterAndButton() {
        if (!chatRefs) return;
        const len = chatRefs.input.value.length;
        const remaining = Math.max(0, MAX_INPUT_LENGTH - len);
        chatRefs.counter.textContent = `残り ${remaining} 文字`;

        chatRefs.counter.classList.remove("char-counter--warn", "char-counter--limit");
        if (remaining === 0) {
            chatRefs.counter.classList.add("char-counter--limit");
        } else if (remaining <= 35) {
            chatRefs.counter.classList.add("char-counter--warn");
        }

        const trimmed = chatRefs.input.value.trim();
        chatRefs.sendButton.disabled = isSending || trimmed.length === 0 || len > MAX_INPUT_LENGTH;
    }

    function autoResizeTextarea() {
        if (!chatRefs) return;
        chatRefs.input.style.height = "auto";
        const nextHeight = Math.min(112, chatRefs.input.scrollHeight);
        chatRefs.input.style.height = `${nextHeight}px`;
        chatRefs.input.style.overflowY = chatRefs.input.scrollHeight > 112 ? "auto" : "hidden";
    }

    // =========================================================================
    // 6. 認証済みワークスペースの構築＆ロック処理
    // =========================================================================
    function mountChatWorkspace(workspaceConfig) {
        chatMount.replaceChildren();
        chatHistory = [];

        const workspace = document.createElement("div");
        workspace.className = "chat-workspace";

        // ヘッダー
        const header = document.createElement("header");
        header.className = "chat-header";

        const brand = document.createElement("div");
        brand.className = "chat-header__brand";

        const emblem = document.createElement("div");
        emblem.className = "chat-header__emblem";
        emblem.appendChild(buildSantaBadgeSvg());

        const titles = document.createElement("div");
        titles.className = "chat-header__titles";

        const titleEl = document.createElement("h1");
        titleEl.className = "chat-header__title";
        titleEl.textContent = workspaceConfig?.headerTitle || "サンタさんの秘密チャット";

        const metaEl = document.createElement("div");
        metaEl.className = "chat-header__meta";
        const statusDot = document.createElement("span");
        statusDot.className = "status-dot";
        statusDot.setAttribute("aria-hidden", "true");
        const countdownParts = getChristmasCountdownParts();
        const statusMain = document.createElement("span");
        statusMain.textContent = countdownParts.main;
        const statusSuffix = document.createElement("span");
        statusSuffix.className = "meta-suffix";
        statusSuffix.textContent = countdownParts.suffix;
        metaEl.appendChild(statusDot);
        metaEl.appendChild(statusMain);
        metaEl.appendChild(statusSuffix);

        titles.appendChild(titleEl);
        titles.appendChild(metaEl);
        brand.appendChild(emblem);
        brand.appendChild(titles);

        const lockBtn = document.createElement("button");
        lockBtn.type = "button";
        lockBtn.className = "lock-button";
        lockBtn.appendChild(buildLockIconSvg());
        const lockLabel = document.createElement("span");
        lockLabel.textContent = "ロック";
        lockBtn.appendChild(lockLabel);
        lockBtn.addEventListener("click", () => lockWorkspace("セッションをロックし、会話履歴を消去しました。"));

        header.appendChild(brand);
        header.appendChild(lockBtn);

        // メッセージ一覧
        const messages = document.createElement("div");
        messages.className = "chat-messages";
        messages.id = "chat-messages";

        // ウェルカムカード（復号済み設定より生成）
        const welcomeRow = document.createElement("div");
        welcomeRow.className = "msg-row msg-row--bot";
        const welcomeBubble = document.createElement("div");
        welcomeBubble.className = "msg-bubble";

        const wHeader = document.createElement("div");
        wHeader.className = "msg-header";
        const wSender = document.createElement("div");
        wSender.className = "msg-sender";
        const wIcon = document.createElement("span");
        wIcon.className = "msg-sender__icon";
        wIcon.appendChild(buildElfBadgeSvg());
        const wName = document.createElement("span");
        wName.textContent = workspaceConfig?.welcomeTitle || "クリスマス特化型検索AIへようこそ";
        wSender.appendChild(wIcon);
        wSender.appendChild(wName);
        const wTag = document.createElement("span");
        wTag.className = "msg-tag";
        wTag.textContent = "North Pole Live";
        wHeader.appendChild(wSender);
        wHeader.appendChild(wTag);
        welcomeBubble.appendChild(wHeader);

        const wBody = document.createElement("div");
        wBody.className = "msg-body--paragraphs";
        const paragraphs = Array.isArray(workspaceConfig?.welcomeParagraphs)
            ? workspaceConfig.welcomeParagraphs
            : [
                "こんにちは！サンタさんの移動やクリスマスの魔法について、エルフのロジスティクスチームとともにお答えします。",
                "フライトレーダーやNORADの追跡情報、ご希望のプレゼントについても遠慮なくお尋ねください。",
            ];
        for (const line of paragraphs) {
            const p = document.createElement("p");
            p.textContent = line;
            wBody.appendChild(p);
        }
        welcomeBubble.appendChild(wBody);

        const prompts = Array.isArray(workspaceConfig?.quickPrompts) ? workspaceConfig.quickPrompts : [];
        if (prompts.length > 0) {
            const chips = document.createElement("div");
            chips.className = "quick-prompts";
            for (const q of prompts) {
                const chip = document.createElement("button");
                chip.type = "button";
                chip.className = "quick-chip";
                chip.textContent = q;
                chip.addEventListener("click", () => {
                    if (isSending || !chatRefs) return;
                    chatRefs.input.value = q.slice(0, MAX_INPUT_LENGTH);
                    autoResizeTextarea();
                    updateCounterAndButton();
                    sendMessage();
                });
                chips.appendChild(chip);
            }
            welcomeBubble.appendChild(chips);
        }

        welcomeRow.appendChild(welcomeBubble);
        messages.appendChild(welcomeRow);

        // コンポーザー
        const composer = document.createElement("div");
        composer.className = "chat-composer";

        const composerBox = document.createElement("div");
        composerBox.className = "composer-box";

        const textarea = document.createElement("textarea");
        textarea.id = "user-input";
        textarea.className = "composer-input";
        textarea.rows = 1;
        textarea.maxLength = MAX_INPUT_LENGTH;
        textarea.placeholder = "サンタさんやプレゼントを質問...";
        textarea.setAttribute("aria-label", "メッセージ入力");

        const sendBtn = document.createElement("button");
        sendBtn.type = "button";
        sendBtn.id = "send-button";
        sendBtn.className = "send-button";
        sendBtn.disabled = true;
        sendBtn.setAttribute("aria-label", "送信");
        sendBtn.appendChild(buildSendIconSvg());

        composerBox.appendChild(textarea);
        composerBox.appendChild(sendBtn);

        const metaRow = document.createElement("div");
        metaRow.className = "composer-meta";

        const hint = document.createElement("span");
        hint.className = "composer-meta__hint";
        hint.textContent = "メモリ内履歴のみ（リロードで完全消去）";

        const counter = document.createElement("span");
        counter.id = "char-counter";
        counter.className = "char-counter";
        counter.textContent = `残り ${MAX_INPUT_LENGTH} 文字`;

        metaRow.appendChild(hint);
        metaRow.appendChild(counter);

        composer.appendChild(composerBox);
        composer.appendChild(metaRow);

        workspace.appendChild(header);
        workspace.appendChild(messages);
        workspace.appendChild(composer);

        chatMount.appendChild(workspace);

        chatRefs = {
            messages,
            input: textarea,
            sendButton: sendBtn,
            counter,
        };

        textarea.addEventListener("input", () => {
            autoResizeTextarea();
            updateCounterAndButton();
        });

        textarea.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                event.preventDefault();
                if (!sendBtn.disabled) {
                    sendMessage();
                }
            }
        });

        sendBtn.addEventListener("click", () => {
            if (!sendBtn.disabled) {
                sendMessage();
            }
        });

        authGate.hidden = true;
        chatMount.hidden = false;
        polarShell.dataset.locked = "false";
        updateCounterAndButton();
        textarea.focus();
    }

    function lockWorkspace(noticeText) {
        chatHistory = [];
        authSession = { token: null, aesKey: null };
        isSending = false;
        chatRefs = null;
        chatMount.replaceChildren();
        chatMount.hidden = true;
        authGate.hidden = false;
        polarShell.dataset.locked = "true";

        if (noticeText) {
            authError.textContent = noticeText;
            authError.hidden = false;
        } else {
            authError.hidden = true;
        }
        passwordInput.value = "";
        passwordInput.focus();
    }

    // =========================================================================
    // 7. Cloudflare Worker 認証＆暗号化チャット通信
    // =========================================================================
    async function handleUnlock(event) {
        event.preventDefault();
        if (isUnlocking) return;

        const password = passwordInput.value;
        if (!password) {
            authError.textContent = "パスワードを入力してください。";
            authError.hidden = false;
            return;
        }

        isUnlocking = true;
        authError.hidden = true;
        unlockButton.disabled = true;
        const labelEl = unlockButton.querySelector(".unlock-button__label");
        if (labelEl) labelEl.textContent = "認証・復号中...";

        try {
            const response = await fetch(WORKER_URL, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ action: "unlock", password }),
            });

            if (response.status === 401) {
                throw new Error("パスワードが正しくありません。");
            }
            if (response.status === 403) {
                throw new Error("許可されていない送信元からのアクセスです。");
            }
            if (response.status === 429) {
                throw new Error("試行回数が上限に達しました。1分ほど待ってから再度お試しください。");
            }
            if (!response.ok) {
                throw new Error("北極ゲートとの通信に失敗しました。しばらくしてからお試しください。");
            }

            const data = await response.json();
            if (!data?.salt || !data?.iv || !data?.ciphertext) {
                throw new Error("暗号化応答の形式が正しくありません。");
            }

            const unlockAesKey = await deriveUnlockAesKey(password, base64ToBytes(data.salt));
            const bundle = await decryptJsonPayload(unlockAesKey, data.iv, data.ciphertext);

            if (!bundle?.sessionToken || !bundle?.aesSessionKeyB64) {
                throw new Error("復号されたセッション情報が不完全です。");
            }

            const sessionAesKey = await importSessionAesKey(bundle.aesSessionKeyB64);
            authSession = {
                token: bundle.sessionToken,
                aesKey: sessionAesKey,
            };

            passwordInput.value = "";
            mountChatWorkspace(bundle.workspaceConfig);
        } catch (error) {
            authError.textContent = error instanceof Error ? error.message : "認証に失敗しました。";
            authError.hidden = false;
            passwordInput.focus();
            passwordInput.select();
        } finally {
            isUnlocking = false;
            unlockButton.disabled = false;
            if (labelEl) labelEl.textContent = "聖夜の北極回線を開く";
        }
    }

    async function sendMessage() {
        if (!chatRefs || isSending || !authSession.token || !authSession.aesKey) return;

        const rawText = chatRefs.input.value.trim();
        if (!rawText) return;
        if (rawText.length > MAX_INPUT_LENGTH) {
            updateCounterAndButton();
            return;
        }

        isSending = true;
        chatRefs.input.value = "";
        autoResizeTextarea();
        chatRefs.input.disabled = true;
        updateCounterAndButton();

        appendMessageBubble(rawText, "user");
        chatHistory.push({
            role: "user",
            parts: [{ text: rawText }],
        });

        const recentHistory = chatHistory.slice(-MAX_HISTORY_MESSAGES);
        const judgment = analyzeGiftRequest(rawText);

        const thinkingRow = createThinkingElement();
        chatRefs.messages.appendChild(thinkingRow);
        thinkingRow.scrollIntoView({ behavior: "smooth", block: "end" });

        try {
            const encryptedPayload = await encryptJsonPayload(authSession.aesKey, {
                history: recentHistory,
                judgment,
            });

            const response = await fetch(WORKER_URL, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${authSession.token}`,
                },
                body: JSON.stringify({
                    action: "chat",
                    iv: encryptedPayload.iv,
                    ciphertext: encryptedPayload.ciphertext,
                }),
            });

            if (response.status === 401) {
                thinkingRow.remove();
                lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
                return;
            }

            if (!response.ok) {
                throw new Error(`HTTP_${response.status}`);
            }

            const result = await response.json();
            if (!result?.encrypted || !result?.iv || !result?.ciphertext) {
                throw new Error("INVALID_ENCRYPTED_RESPONSE");
            }

            const decrypted = await decryptJsonPayload(
                authSession.aesKey,
                result.iv,
                result.ciphertext
            );

            const replyText = String(decrypted?.reply || "").trim();
            if (!replyText) {
                throw new Error("EMPTY_REPLY");
            }

            thinkingRow.remove();

            const badge = decrypted.grounded ? "Web検索確認済み" : "北極エルフ案内";
            appendMessageBubble(replyText, "bot", { badge, isFallback: false });
            chatHistory.push({
                role: "model",
                parts: [{ text: replyText }],
            });
        } catch (_err) {
            // 通信エラー時もエラー画面で止めずエルフの自然代替応答で継続
            thinkingRow.remove();
            const fallbackReply = buildElfFallbackReply(rawText, judgment);
            appendMessageBubble(fallbackReply, "bot", {
                badge: "エルフ予備回線",
                isFallback: true,
            });
            chatHistory.push({
                role: "model",
                parts: [{ text: fallbackReply }],
            });
        } finally {
            isSending = false;
            if (chatRefs) {
                chatRefs.input.disabled = false;
                updateCounterAndButton();
                chatRefs.input.focus();
            }
        }
    }

    // =========================================================================
    // 8. 初期化
    // =========================================================================
    if (countdownBadge) {
        countdownBadge.textContent = getChristmasStatusLabel();
    }

    if (togglePasswordBtn && passwordInput) {
        togglePasswordBtn.addEventListener("click", () => {
            const isHidden = passwordInput.type === "password";
            passwordInput.type = isHidden ? "text" : "password";
            togglePasswordBtn.setAttribute("aria-pressed", String(isHidden));
            togglePasswordBtn.setAttribute("aria-label", isHidden ? "パスワードを隠す" : "パスワードを表示");
        });
    }

    if (unlockForm) {
        unlockForm.addEventListener("submit", handleUnlock);
    }

    initWinterCanvas();
})();
