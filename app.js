(() => {
    "use strict";

    // =========================================================================
    // 接続先設定（APIキー・システムプロンプトは worker.js に完全隔離）
    // =========================================================================
    const WORKER_URL = "https://santa-chat-proxy.t57181150-c2d.workers.dev";
    const MAX_INPUT_LENGTH = 200;
    const MAX_HISTORY_MESSAGES = 15; // API文脈送信用の直近7往復＋今回入力（奇数上限・送信回数自体は完全に無制限）
    const HKDF_INFO = "santa-vault-unlock-v1";
    const RETRY_WINDOW_MS = 5_000;
    const COOLDOWN_LAST_CHANCE_MS = 60_000;
    const CONNECT_TIMEOUT_MS = 8_500;
    const STREAM_IDLE_TIMEOUT_MS = 42_000;

    // =========================================================================
    // メモリ内状態のみ保持（ブラウザ永続保存・Cookie 未使用）
    // =========================================================================
    let chatHistory = [];
    let santaThoughtNotes = []; // 今セッション中にユーザーが語ったサンタへの想い（リロードで完全消去）
    let authSession = {
        token: null,
        aesKey: null,
    };
    let isUnlocking = false;
    let isSending = false;
    let webSearchEnabled = true;
    let activeCacheBars = [];
    let turnDomRows = new Map();
    let deleteTurnButtons = [];
    let editTurnButtons = [];
    let pendingEditState = null;
    let nextTurnId = 1;
    let cachedClientLocation = null;
    let triggerChristmasSparkleBurst = null;
    let googleClientIdConfig = "";
    let currentConversationId = null;
    let currentConversationOwnerSub = null;
    let cachedGuestDeviceId = "";
    let activeBanInfo = null;
    let banCountdownTimer = null;
    let accountState = {
        accountToken: null,
        user: null,
        conversations: [],
        loading: false,
        errorText: "",
        noticeText: "",
    };
    let gsiScriptRequested = false;
    let gsiInitializedKey = "";
    let gsiAuthMode = "popup";
    let pendingRedirectTicket = "";
    let pendingRedirectError = "";

    function generateFallbackGuestDeviceId() {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return `dev_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
        }
        return `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    }

    async function resolveOrCreateGuestDeviceId() {
        if (cachedGuestDeviceId) return cachedGuestDeviceId;
        if (typeof window === "undefined" || typeof window.indexedDB === "undefined") {
            cachedGuestDeviceId = generateFallbackGuestDeviceId();
            return cachedGuestDeviceId;
        }
        try {
            const id = await new Promise((resolve) => {
                const timer = setTimeout(() => resolve(""), 900);
                try {
                    const req = window.indexedDB.open("santa_polar_identity", 1);
                    req.onupgradeneeded = () => {
                        const db = req.result;
                        if (!db.objectStoreNames.contains("device")) {
                            db.createObjectStore("device");
                        }
                    };
                    req.onerror = () => {
                        clearTimeout(timer);
                        resolve("");
                    };
                    req.onsuccess = () => {
                        const db = req.result;
                        try {
                            const tx = db.transaction("device", "readwrite");
                            const store = tx.objectStore("device");
                            const getReq = store.get("id");
                            getReq.onsuccess = () => {
                                const existing = typeof getReq.result === "string" ? getReq.result.trim() : "";
                                if (/^[a-zA-Z0-9_-]{8,64}$/.test(existing)) {
                                    clearTimeout(timer);
                                    try { db.close(); } catch {}
                                    resolve(existing);
                                    return;
                                }
                                const fresh = generateFallbackGuestDeviceId();
                                const putReq = store.put(fresh, "id");
                                putReq.onsuccess = () => {
                                    clearTimeout(timer);
                                    try { db.close(); } catch {}
                                    resolve(fresh);
                                };
                                putReq.onerror = () => {
                                    clearTimeout(timer);
                                    try { db.close(); } catch {}
                                    resolve(fresh);
                                };
                            };
                            getReq.onerror = () => {
                                clearTimeout(timer);
                                try { db.close(); } catch {}
                                resolve("");
                            };
                        } catch {
                            clearTimeout(timer);
                            try { db.close(); } catch {}
                            resolve("");
                        }
                    };
                } catch {
                    clearTimeout(timer);
                    resolve("");
                }
            });
            cachedGuestDeviceId = id || generateFallbackGuestDeviceId();
        } catch {
            cachedGuestDeviceId = generateFallbackGuestDeviceId();
        }
        return cachedGuestDeviceId;
    }

    function isWorkspaceReadOnlyLocked() {
        return Boolean(activeBanInfo?.blocked);
    }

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
            return { main: "今夜はクリスマスイブ！サンタ出動準備中", suffix: " • 北極工房オンライン" };
        }
        if (todayStart.getTime() === xmas.getTime()) {
            return { main: "メリークリスマス！サンタさん配達中", suffix: " • 北極工房オンライン" };
        }

        const nextEve = todayStart > xmas ? new Date(year + 1, 11, 24) : eve;
        const daysLeft = Math.round((nextEve.getTime() - todayStart.getTime()) / 86_400_000);
        return { main: `クリスマスイブまであと ${daysLeft} 日`, suffix: " • 北極工房オンライン" };
    }

    function getChristmasStatusLabel() {
        const parts = getChristmasCountdownParts();
        return `${parts.main}${parts.suffix}`;
    }

    // =========================================================================
    // 1. 60fps 聖夜の雪結晶・ダイヤモンド星屑・サンタそり＆4頭トナカイ Canvas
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
        let burstStars = [];
        let rafId = 0;
        let lastTime = performance.now();

        triggerChristmasSparkleBurst = () => {
            if (reduceMotion || !width || !height) return;
            const originX = width * 0.5;
            const originY = height * 0.72;
            for (let i = 0; i < 18; i += 1) {
                const angle = -Math.PI + Math.random() * Math.PI * 2;
                const speed = 48 + Math.random() * 130;
                burstStars.push({
                    x: originX + (Math.random() - 0.5) * Math.min(width * 0.4, 240),
                    y: originY + (Math.random() - 0.5) * 40,
                    vx: Math.cos(angle) * speed,
                    vy: Math.sin(angle) * speed - 40,
                    r: 3 + Math.random() * 3.8,
                    life: 1.0,
                    tone: i % 3, // 0: gold, 1: ruby, 2: emerald
                });
            }
            if (burstStars.length > 72) {
                burstStars = burstStars.slice(-72);
            }
        };

        const sleighState = {
            active: true,
            x: -240,
            baseY: 112,
            speed: 92,
            cooldown: 0,
            phase: 0,
        };

        function createParticle(randomY) {
            const roll = Math.random();
            // 0: 遠景ボケ光粒, 1: 中景雪粒, 2: 近景6角雪結晶, 3: 魔法の金粉, 4: 4角クリスマススター, 5: 聖夜イルミボケ玉
            const kind = roll < 0.25 ? 0 : roll < 0.54 ? 1 : roll < 0.72 ? 2 : roll < 0.84 ? 3 : roll < 0.93 ? 4 : 5;
            const radius =
                kind === 0
                    ? 1.4 + Math.random() * 2.0
                    : kind === 1
                    ? 1.8 + Math.random() * 2.2
                    : kind === 2
                    ? 4.8 + Math.random() * 4.2
                    : kind === 3
                    ? 1.6 + Math.random() * 2.2
                    : kind === 4
                    ? 4.0 + Math.random() * 3.0
                    : 2.8 + Math.random() * 4.2;

            return {
                kind,
                x: Math.random() * width,
                y: randomY ? Math.random() * height : -18 - Math.random() * 48,
                radius,
                speedY:
                    kind === 0
                        ? 13 + Math.random() * 15
                        : kind === 1
                        ? 24 + Math.random() * 22
                        : kind === 2
                        ? 34 + Math.random() * 22
                        : kind === 5
                        ? 10 + Math.random() * 14
                        : 18 + Math.random() * 16,
                driftAmp: kind === 2 ? 22 : kind === 3 ? 28 : kind === 5 ? 20 : 14,
                driftFreq: 0.45 + Math.random() * 0.75,
                phase: Math.random() * Math.PI * 2,
                rot: Math.random() * Math.PI * 2,
                rotSpeed: (Math.random() - 0.5) * 0.9,
                bokehColor: kind === 5 ? (Math.random() < 0.45 ? "244, 63, 94" : Math.random() < 0.7 ? "52, 211, 153" : "253, 224, 138") : "",
                alpha:
                    kind === 0
                        ? 0.2 + Math.random() * 0.24
                        : kind === 1
                        ? 0.4 + Math.random() * 0.35
                        : kind === 2
                        ? 0.36 + Math.random() * 0.36
                        : kind === 5
                        ? 0.16 + Math.random() * 0.24
                        : 0.34 + Math.random() * 0.42,
            };
        }

        function drawCrystalFlake(x, y, r, rot, alpha) {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(rot);
            ctx.strokeStyle = `rgba(238, 248, 255, ${alpha})`;
            ctx.lineWidth = Math.max(0.9, r * 0.15);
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

            // 結晶の小さな枝
            if (r >= 6) {
                const branchR = r * 0.58;
                for (let j = 0; j < 6; j += 1) {
                    const a = (Math.PI / 3) * j;
                    const bx = Math.cos(a) * branchR;
                    const by = Math.sin(a) * branchR;
                    ctx.beginPath();
                    ctx.moveTo(bx, by);
                    ctx.lineTo(bx + Math.cos(a + 0.55) * (r * 0.24), by + Math.sin(a + 0.55) * (r * 0.24));
                    ctx.moveTo(bx, by);
                    ctx.lineTo(bx + Math.cos(a - 0.55) * (r * 0.24), by + Math.sin(a - 0.55) * (r * 0.24));
                    ctx.stroke();
                }
            }
            ctx.restore();
        }

        function drawDiamondStar(x, y, r, rot, alpha) {
            ctx.save();
            ctx.translate(x, y);
            ctx.rotate(rot);
            ctx.fillStyle = `rgba(253, 230, 138, ${alpha})`;
            ctx.beginPath();
            ctx.moveTo(0, -r);
            ctx.lineTo(r * 0.24, -r * 0.24);
            ctx.lineTo(r, 0);
            ctx.lineTo(r * 0.24, r * 0.24);
            ctx.lineTo(0, r);
            ctx.lineTo(-r * 0.24, r * 0.24);
            ctx.lineTo(-r, 0);
            ctx.lineTo(-r * 0.24, -r * 0.24);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
        }

        function drawSantaSleigh(x, y, scale) {
            ctx.save();
            ctx.translate(x, y);
            ctx.scale(scale, scale);

            // ソリランナー
            ctx.strokeStyle = "rgba(253, 230, 138, 0.85)";
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(-48, 13);
            ctx.quadraticCurveTo(-24, 17, -2, 13);
            ctx.quadraticCurveTo(6, 12, 9, 4);
            ctx.stroke();

            // ソリの荷台＋赤いボディ＋プレゼント袋
            ctx.fillStyle = "rgba(159, 18, 57, 0.92)";
            ctx.beginPath();
            ctx.moveTo(-43, 10);
            ctx.lineTo(-47, -6);
            ctx.quadraticCurveTo(-33, -17, -23, -5);
            ctx.lineTo(-9, -5);
            ctx.quadraticCurveTo(-3, 2, 0, 10);
            ctx.closePath();
            ctx.fill();
            ctx.stroke();

            // 後ろに積まれたプレゼント袋
            ctx.fillStyle = "rgba(180, 130, 52, 0.9)";
            ctx.beginPath();
            ctx.arc(-34, -8, 6.2, 0, Math.PI * 2);
            ctx.fill();

            // サンタさん（帽子・ポンポン・手を振るポーズ）
            ctx.fillStyle = "rgba(225, 29, 72, 0.95)";
            ctx.beginPath();
            ctx.arc(-18, -11, 5, 0, Math.PI * 2);
            ctx.fill();
            ctx.fillStyle = "#fffdf7";
            ctx.beginPath();
            ctx.arc(-25, -16, 2.2, 0, Math.PI * 2);
            ctx.fill();

            // 手綱
            ctx.strokeStyle = "rgba(253, 230, 138, 0.52)";
            ctx.lineWidth = 0.85;
            ctx.beginPath();
            ctx.moveTo(-8, -3);
            ctx.quadraticCurveTo(32, 3, 76, -6);
            ctx.stroke();

            // 4頭のトナカイ編隊（先頭は赤い鼻ルドルフ）
            const reindeerOffsets = [
                { ox: 20, oy: 2, lead: false },
                { ox: 38, oy: -1, lead: false },
                { ox: 56, oy: -4, lead: false },
                { ox: 76, oy: -7, lead: true },
            ];
            for (const r of reindeerOffsets) {
                ctx.save();
                ctx.translate(r.ox, r.oy);
                ctx.fillStyle = "rgba(18, 30, 62, 0.94)";
                ctx.strokeStyle = "rgba(253, 230, 138, 0.65)";
                ctx.lineWidth = 0.95;

                ctx.beginPath();
                ctx.ellipse(0, 0, 7.6, 4, -0.1, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();

                ctx.beginPath();
                ctx.moveTo(4.5, -2);
                ctx.lineTo(9.5, -7.8);
                ctx.lineTo(13.5, -6.8);
                ctx.lineTo(10.5, -2.8);
                ctx.closePath();
                ctx.fill();

                ctx.beginPath();
                ctx.moveTo(8.5, -7.5);
                ctx.lineTo(6.5, -13.5);
                ctx.moveTo(7.5, -10.5);
                ctx.lineTo(10.5, -12.5);
                ctx.stroke();

                ctx.beginPath();
                ctx.moveTo(-4.5, 3);
                ctx.lineTo(-8.5, 8.8);
                ctx.moveTo(3.8, 3);
                ctx.lineTo(8.5, 7.8);
                ctx.stroke();

                if (r.lead) {
                    ctx.fillStyle = "#fb7185";
                    ctx.shadowColor = "#f43f5e";
                    ctx.shadowBlur = 14;
                    ctx.beginPath();
                    ctx.arc(14, -6.8, 2.6, 0, Math.PI * 2);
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

            const targetCount = Math.min(120, Math.max(60, Math.floor((width * height) / 13000)));
            particles = Array.from({ length: targetCount }, () => createParticle(true));
            sleighState.baseY = Math.max(66, height * 0.13);
            if (reduceMotion) {
                sleighState.x = Math.min(width * 0.24, 240);
            }
        }

        function drawFrame(now) {
            const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
            lastTime = now;

            ctx.clearRect(0, 0, width, height);

            // 雪結晶＆クリスマススター＆魔法の金粉
            for (let i = 0; i < particles.length; i += 1) {
                const p = particles[i];
                if (!reduceMotion) {
                    p.y += p.speedY * dt;
                    p.phase += p.driftFreq * dt;
                    p.x += Math.sin(p.phase) * p.driftAmp * dt;
                    p.rot += p.rotSpeed * dt;
                }

                if (p.y > height + 24) {
                    particles[i] = createParticle(false);
                    continue;
                }
                if (p.x < -26) p.x = width + 22;
                if (p.x > width + 26) p.x = -22;

                if (p.kind === 2) {
                    drawCrystalFlake(p.x, p.y, p.radius, p.rot, p.alpha);
                } else if (p.kind === 4) {
                    drawDiamondStar(p.x, p.y, p.radius, p.rot, p.alpha);
                } else if (p.kind === 3 || p.kind === 0 || p.kind === 5) {
                    const grad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.radius * 2.4);
                    const rgb = p.kind === 5 ? p.bokehColor : p.kind === 3 ? "253, 224, 138" : "220, 240, 255";
                    grad.addColorStop(0, `rgba(${rgb}, ${p.alpha})`);
                    grad.addColorStop(0.55, `rgba(${rgb}, ${p.alpha * 0.36})`);
                    grad.addColorStop(1, `rgba(${rgb}, 0)`);
                    ctx.fillStyle = grad;
                    ctx.beginPath();
                    ctx.arc(p.x, p.y, p.radius * 2.4, 0, Math.PI * 2);
                    ctx.fill();
                } else {
                    ctx.fillStyle = `rgba(244, 249, 255, ${p.alpha})`;
                    ctx.beginPath();
                    ctx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
                    ctx.fill();
                }
            }

            // メッセージ送信・解除時のクリスマススター祝福バースト
            if (!reduceMotion && burstStars.length > 0) {
                for (let b = burstStars.length - 1; b >= 0; b -= 1) {
                    const s = burstStars[b];
                    s.life -= dt * 1.15;
                    if (s.life <= 0) {
                        burstStars.splice(b, 1);
                        continue;
                    }
                    s.x += s.vx * dt;
                    s.y += s.vy * dt;
                    s.vy += 65 * dt;
                    ctx.save();
                    if (s.tone === 0) {
                        drawDiamondStar(s.x, s.y, s.r * s.life, s.life * 3, s.life * 0.9);
                    } else {
                        ctx.fillStyle = s.tone === 1
                            ? `rgba(251, 113, 133, ${s.life * 0.85})`
                            : `rgba(110, 231, 183, ${s.life * 0.82})`;
                        ctx.beginPath();
                        ctx.arc(s.x, s.y, s.r * 0.65 * s.life, 0, Math.PI * 2);
                        ctx.fill();
                    }
                    ctx.restore();
                }
            }

            // 空飛ぶサンタそり＆4頭トナカイ＆キラめくトレイル
            if (!reduceMotion) {
                if (sleighState.active) {
                    sleighState.x += sleighState.speed * dt;
                    sleighState.phase += dt * 1.45;
                    const sy = sleighState.baseY + Math.sin(sleighState.phase) * 14;

                    if (Math.random() < 0.85) {
                        sleighTrail.push({
                            x: sleighState.x - 44,
                            y: sy + 7 + (Math.random() - 0.5) * 10,
                            r: 1.6 + Math.random() * 2.5,
                            life: 1.0,
                            isRuby: Math.random() < 0.25,
                        });
                    }

                    for (let i = sleighTrail.length - 1; i >= 0; i -= 1) {
                        const t = sleighTrail[i];
                        t.life -= dt * 0.78;
                        if (t.life <= 0) {
                            sleighTrail.splice(i, 1);
                            continue;
                        }
                        ctx.fillStyle = t.isRuby
                            ? `rgba(251, 113, 133, ${t.life * 0.65})`
                            : `rgba(253, 224, 138, ${t.life * 0.75})`;
                        ctx.beginPath();
                        ctx.arc(t.x, t.y, t.r * t.life, 0, Math.PI * 2);
                        ctx.fill();
                    }

                    drawSantaSleigh(sleighState.x, sy, width < 640 ? 0.86 : 1.18);

                    if (sleighState.x > width + 200) {
                        sleighState.active = false;
                        sleighState.cooldown = 2.5;
                    }
                } else {
                    sleighTrail = [];
                    sleighState.cooldown -= dt;
                    if (sleighState.cooldown <= 0) {
                        sleighState.active = true;
                        sleighState.x = -190;
                        sleighState.baseY = Math.max(58, Math.min(height * 0.22, 165));
                    }
                }
            } else {
                drawSantaSleigh(sleighState.x, sleighState.baseY, width < 640 ? 0.86 : 1.1);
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

    function getRecentThoughtTexts(maxTurnId = null) {
        const filtered =
            typeof maxTurnId === "number"
                ? santaThoughtNotes.filter((item) => item.turnId <= maxTurnId)
                : santaThoughtNotes;
        return filtered.map((item) => item.text).filter(Boolean).slice(-4);
    }

    function classifyUserDialogContext(rawText, giftJudgment) {
        const text = String(rawText || "").trim();
        const normalized = text.normalize("NFKC").toLowerCase();

        if (giftJudgment && giftJudgment.category !== "一般質問") {
            const giftWish = /欲し|ほし|お願い|頼[むみ]|期待|楽しみ|dream|want|wish/i.test(normalized);
            return {
                intent: "gift",
                emotionTone: giftWish ? "プレゼントへの期待・ワクワク感" : "プレゼントについての相談",
                recentThoughts: getRecentThoughtTexts(),
            };
        }

        const hasTrackingOrPriceCue =
            /norad|フライト|レーダー|追跡|トラッカー|最新|今年|現在|価格|値段|いくら|相場|発売|ランキング|人気|在庫|天気|ニュース|どこ|場所|位置|price|cost|latest|where|track|flight|news/i.test(
                normalized
            );

        const thoughtRegex =
            /信じ|思[いうえ]|感じ|好き|大好き|尊敬|すご[いく]|応援|素敵|優し[いく]|夢|希望|心|気持|サンタ観|印象|思い出|子供|子ども|昔|大人に|友達に|いない|ウソ|嘘|本当[はに]?|大変|心配|寂し|悲し|嬉し|楽し|ありがた|感謝|伝えたい|手紙|ずっと|これからも|僕にとって|私にとって|俺にとって|自分にとって|サンタは|サンタって|サンタさんって|believe|think|feel|love|miss|wonder|hope|real|true|kind|memory|childhood|heart|letter|grateful/i;

        const isFactualQuestionCue =
            /(?:何時|いつ|何日|何一|何にち|あと何|カウントダウン|曜日|日付|今日の日付|今日は?(?:何|なん)|天気|気温|降水|予報|トラッカー|追いかけよう|tracker|どこ|どうやっ|どう[すし]て|なぜ|誰|どれ|いくら|値段|価格|何歳|何人|何頭|いくつ|名前|意味|違い|比較|歴史|起源|理由|方法|仕組み|用意でき|見[えみ]る|見込[めま]れ|届[くき]|もらえ|来[るま]|飛べ|入[るれ]|住んで|本当|実際|教えて|知りた|what|how|why|when|where|who|which|can\s+i|is\s+santa)/i;

        const softOpinionRegex = /(?:かな|よね|だなぁ|だな|と思う|気がする|なんです|なんだ|だよ|ですね)[！!。？?\s]*$/i;

        const isOpinionOrEmotionOnly =
            (thoughtRegex.test(normalized) && !/本当|実際/.test(normalized)) ||
            (softOpinionRegex.test(normalized) && !isFactualQuestionCue.test(normalized));

        if (!hasTrackingOrPriceCue && /サンタ|クリスマス|プレゼント|エルフ|トナカイ|santa|christmas/i.test(normalized) && isOpinionOrEmotionOnly) {
            let emotionTone = "サンタクロースについての個人的な想い・考察";
            if (/いない|ウソ|嘘|友達|大人|大変|疲|心配|寂し|悲し|不安|無理|疑|real|tired|sad|worry|hard/i.test(normalized)) {
                emotionTone = "揺れる気持ち・心配や純粋な問いかけ";
            } else if (/信じ|大好き|好き|尊敬|すご|応援|素敵|優し|希望|幸せ|夢|嬉し|感謝|ありがと|believe|love|hope|kind|thank/i.test(normalized)) {
                emotionTone = "サンタへの信頼・憧れ・温かい想い";
            } else if (/思い出|昔|子供|子ども|手紙|伝え|願|memory|childhood|wish|letter/i.test(normalized)) {
                emotionTone = "思い出・願い・メッセージ";
            }

            return {
                intent: "santa_thoughts",
                emotionTone,
                recentThoughts: getRecentThoughtTexts(),
            };
        }

        const pureGreetingRegex =
            /^(?:こんにちは|こんばんは|おはよう|おはようございます|はじめまして|よろしく|よろしくお願いします|メリークリスマス|ハッピーホリデー|ハロー|やあ|おつかれ|お疲れ様|サンタさん|merry\s*christmas|happy\s*holidays|hello|hi|hey|good\s*morning|good\s*evening|greetings)[！!。、,.〜～\s]*$/i;
        const startsWithGreeting =
            /^(?:こんにちは|こんばんは|おはよう|はじめまして|メリークリスマス|hello|hi|hey|good\s*morning|good\s*evening)/i.test(
                normalized
            );

        if (pureGreetingRegex.test(normalized) || (startsWithGreeting && !hasTrackingOrPriceCue && text.length <= 24)) {
            return {
                intent: "greeting",
                emotionTone: "温かな挨拶・呼びかけ",
                recentThoughts: getRecentThoughtTexts(),
            };
        }

        return {
            intent: "christmas_question",
            emotionTone: hasTrackingOrPriceCue ? "最新情報・追跡の質問" : "クリスマスの知識・質問",
            recentThoughts: getRecentThoughtTexts(),
        };
    }

    function recordUserThoughtInMemory(rawText, dialogMeta, turnId = null) {
        if (!dialogMeta || dialogMeta.intent !== "santa_thoughts") return;
        const snippet = String(rawText || "").trim().replace(/\s+/g, " ").slice(0, 110);
        if (!snippet || santaThoughtNotes.some((item) => item.text === snippet)) return;
        santaThoughtNotes.push({ text: snippet, turnId });
        if (santaThoughtNotes.length > 5) {
            santaThoughtNotes = santaThoughtNotes.slice(-5);
        }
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
                return "You're very welcome! Even on our quiet North Pole lantern line, I'm right here listening—feel free to share more thoughts or questions about Santa.";
            }
            if (judgment?.intent === "greeting") {
                return "Hello and merry wishes from the North Pole! Our main relay is resting softly for a moment, yet Santa and the elves are wide awake. How are you feeling about Christmas, or what's on your mind about Santa today?";
            }
            if (judgment?.intent === "santa_thoughts") {
                return `Thank you for sharing what you truly think and feel about Santa ("${text.slice(0, 60)}"). Even when our live cloud link pauses briefly, those heartfelt thoughts are the very magic that keeps the sleigh glowing. Tell me more about what Santa means to you!`;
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
                    return "Our live North Pole search link is briefly busy with holiday traffic, but the elves are still here! Feel free to ask about Santa's sleigh route, NORAD tracking, reindeer, or share what you feel about Santa.";
            }
        }

        const trimmed = text.replace(/\s+/g, "");
        if (trimmed.length <= 1 && !/^(サンタ|雪)/.test(trimmed)) {
            return "それはサンタさんのことではないようです。私たちはクリスマスの魔法に関することにしか集中できません。サンタさんに関する質問や、あなたの想いを教えてくださいね。";
        }

        if (judgment?.intent === "greeting") {
            if (/こんばんは/.test(text)) {
                return "こんばんは！今夜も北極の空には美しいオーロラがゆらめいていますよ。今は予備のランタン回線から笑顔でお返事しています。今日あなたがサンタさんについて感じていることや、聞いてみたいことがあれば何でも話してくださいね。";
            }
            if (/おはよう/.test(text)) {
                return "おはようございます！北極の工房ではトナカイたちも元気に朝の準備を進めていますよ。少し検索回線が混み合っていますが、サンタさんについて思っていることやクリスマスのお話をいつでも気軽に聞かせてくださいね。";
            }
            return "こんにちは！北極の秘密チャットへようこそ、お声がけくださって嬉しいです。ただいまメイン回線が一時混み合っているため書庫の控え室からお返事していますが、サンタさんへの想いや気になることをぜひ気軽に話しかけてくださいね。";
        }

        if (judgment?.intent === "santa_thoughts") {
            const excerpt = text.slice(0, 40);
            if (judgment?.emotionTone?.includes("揺れる")) {
                return `「${excerpt}」というお気持ち、とても正直で大切なお話だと感じています。いろんな声を耳にするときほど、サンタさんをどう捉えるか心に揺れが生まれますよね。いま回線が一時混み合っていますが、あなたがそう感じる理由や気持ちをもっと聞かせてもらえると嬉しいです。`;
            }
            return `「${excerpt}」と率直に伝えてくださってありがとうございます。今ちょうど通信が混雑中で予備回線からのお返事になりますが、あなたがサンタさんに向けるその温かな眼差しそのものが北極の灯りになります。ぜひもう少し、あなたにとってのサンタさんへの想いを聞かせてくださいね。`;
        }

        if (/ありがとう|ありがと|感謝/.test(text)) {
            return "どういたしまして！現在、北極の検索回線が少し混み合っていますが、エルフはすぐそばにいます。他に何かお手伝いできることや、話したいことがあればいつでもどうぞ。";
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
                    return "ただいま北極の最新検索回線が混み合っているため、エルフの控え室から直接お答えしています。NORADの追跡情報やトナカイのこと、サンタさんについて感じていることなどがあれば、続けてお尋ねくださいね。";
                }
                return "それはサンタさんのことではないようです。私たちはクリスマスの魔法に関することにしか集中できません。サンタさんに関する質問や、あなたの想いを教えてくださいね。";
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

    function buildSantaPortraitSvg() {
        const svg = createSvgElement("svg", { viewBox: "0 0 48 48", fill: "none", "aria-hidden": "true" });
        // 顔
        svg.appendChild(createSvgElement("circle", { cx: "24", cy: "26", r: "11", fill: "#FDE2C8" }));
        // ほっぺ＆目
        svg.appendChild(createSvgElement("circle", { cx: "18.5", cy: "27", r: "2", fill: "#FB7185", opacity: "0.7" }));
        svg.appendChild(createSvgElement("circle", { cx: "29.5", cy: "27", r: "2", fill: "#FB7185", opacity: "0.7" }));
        svg.appendChild(createSvgElement("circle", { cx: "20.5", cy: "24", r: "1.3", fill: "#1E293B" }));
        svg.appendChild(createSvgElement("circle", { cx: "27.5", cy: "24", r: "1.3", fill: "#1E293B" }));
        // 白いひげ
        svg.appendChild(
            createSvgElement("path", {
                d: "M12 27 C12 38 18 43 24 43 C30 43 36 38 36 27 C33 30 28 29 24 28 C20 29 15 30 12 27 Z",
                fill: "#FFFDF9",
            })
        );
        svg.appendChild(createSvgElement("circle", { cx: "24", cy: "26.5", r: "2.1", fill: "#F43F5E" }));
        // サンタ帽
        svg.appendChild(
            createSvgElement("path", {
                d: "M12 20 C14 7 26 2 37 8 C35 11 36 15 38 17 L37 20 Z",
                fill: "#E11D48",
            })
        );
        svg.appendChild(createSvgElement("circle", { cx: "39", cy: "9", r: "3.6", fill: "#FFFDF9" }));
        svg.appendChild(createSvgElement("rect", { x: "11", y: "17.5", width: "27", height: "5.2", rx: "2.6", fill: "#FFFDF9" }));
        return svg;
    }

    function buildElfBadgeSvg() {
        const svg = createSvgElement("svg", { viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true" });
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
        // 星屑を飛ばすような送信アイコン
        svg.appendChild(createSvgElement("path", { d: "M22 2L11 13" }));
        svg.appendChild(createSvgElement("path", { d: "M22 2L15 22L11 13L2 9L22 2Z" }));
        return svg;
    }

    function buildUiIconSvg(name, sizeClass = "") {
        const svg = createSvgElement("svg", {
            viewBox: "0 0 24 24",
            fill: "none",
            stroke: "currentColor",
            "stroke-width": "1.9",
            "stroke-linecap": "round",
            "stroke-linejoin": "round",
            class: sizeClass ? `ui-icon ${sizeClass}` : "ui-icon",
            "aria-hidden": "true",
        });

        switch (name) {
            case "globe-search":
                svg.appendChild(createSvgElement("circle", { cx: "10", cy: "10", r: "6.5" }));
                svg.appendChild(createSvgElement("path", { d: "M3.8 10h12.4M10 3.5c2 2 2 11 0 13M10 3.5c-2 2-2 11 0 13" }));
                svg.appendChild(createSvgElement("circle", { cx: "16.5", cy: "16.5", r: "3.2", fill: "#0b1a36" }));
                svg.appendChild(createSvgElement("path", { d: "M19 19l2.6 2.6" }));
                break;
            case "refresh-search":
                svg.appendChild(createSvgElement("path", { d: "M20 11a8 8 0 0 0-14.5-4.5M4 4v3.5h3.5" }));
                svg.appendChild(createSvgElement("path", { d: "M4 13a8 8 0 0 0 14.5 4.5M20 20v-3.5h-3.5" }));
                svg.appendChild(createSvgElement("circle", { cx: "11.5", cy: "11.5", r: "2.8" }));
                svg.appendChild(createSvgElement("path", { d: "M13.6 13.6l2 2" }));
                break;
            case "rethink":
                svg.appendChild(createSvgElement("path", { d: "M12 3l1.7 4.3L18 9l-4.3 1.7L12 15l-1.7-4.3L6 9l4.3-1.7Z", fill: "currentColor", "fill-opacity": "0.2" }));
                svg.appendChild(createSvgElement("path", { d: "M18.5 14l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9Z" }));
                svg.appendChild(createSvgElement("path", { d: "M6 15.5a5.5 5.5 0 0 0 5.5 5.5c1.8 0 3.4-.8 4.4-2.1" }));
                break;
            case "query-lens":
                svg.appendChild(createSvgElement("circle", { cx: "10.5", cy: "10.5", r: "6" }));
                svg.appendChild(createSvgElement("path", { d: "M15.2 15.2l5 5" }));
                svg.appendChild(createSvgElement("path", { d: "M10.5 7.5v2M9.5 8.5h2", "stroke-width": "1.5" }));
                break;
            case "vault-cache":
                svg.appendChild(createSvgElement("rect", { x: "3.5", y: "5", width: "17", height: "14", rx: "2.5" }));
                svg.appendChild(createSvgElement("path", { d: "M3.5 10h17M9 14.5h6" }));
                svg.appendChild(createSvgElement("circle", { cx: "7.5", cy: "7.5", r: "0.9", fill: "currentColor" }));
                break;
            case "book":
                svg.appendChild(createSvgElement("path", { d: "M4 5.5C4 4.7 4.7 4 5.5 4H12v15.5H5.5A1.5 1.5 0 0 0 4 21z" }));
                svg.appendChild(createSvgElement("path", { d: "M20 5.5C20 4.7 19.3 4 18.5 4H12v15.5h6.5a1.5 1.5 0 0 1 1.5 1.5z" }));
                svg.appendChild(createSvgElement("path", { d: "M7.5 8.5h2M14.5 8.5h2" }));
                break;
            case "heart-mail":
                svg.appendChild(createSvgElement("rect", { x: "3", y: "5.5", width: "18", height: "13", rx: "2.2" }));
                svg.appendChild(createSvgElement("path", { d: "M4 7l8 6 8-6" }));
                svg.appendChild(createSvgElement("path", { d: "M12 15.2l-1.4-1.3a1 1 0 0 1 1.4-1.4l.1.1.1-.1a1 1 0 0 1 1.4 1.4Z", fill: "currentColor" }));
                break;
            case "tree-star":
                svg.appendChild(createSvgElement("path", { d: "M12 3l1 2.2 2.2 1-2.2 1-1 2.2-1-2.2-2.2-1 2.2-1Z" }));
                svg.appendChild(createSvgElement("path", { d: "M12 10l-5.5 7h11Z" }));
                svg.appendChild(createSvgElement("path", { d: "M12 17v4" }));
                break;
            case "search-pause":
                svg.appendChild(createSvgElement("circle", { cx: "10.5", cy: "10.5", r: "6" }));
                svg.appendChild(createSvgElement("path", { d: "M15.2 15.2l4.8 4.8" }));
                svg.appendChild(createSvgElement("path", { d: "M9.3 8.3v4.4M11.7 8.3v4.4" }));
                break;
            case "check-spark":
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "12", r: "8.5" }));
                svg.appendChild(createSvgElement("path", { d: "M8.5 12.3l2.4 2.4 4.8-4.8" }));
                break;
            case "warn-tri":
                svg.appendChild(createSvgElement("path", { d: "M12 4L3.5 19h17Z" }));
                svg.appendChild(createSvgElement("path", { d: "M12 10v4M12 16.8v.2" }));
                break;
            case "fallback-sleigh":
                svg.appendChild(createSvgElement("rect", { x: "4", y: "9", width: "16", height: "11", rx: "2" }));
                svg.appendChild(createSvgElement("path", { d: "M12 9v11M4 13.5h16M12 9c-1.8 0-3-1.2-3-2.5S10.2 4 12 6c1.8-2 3-1 3 .5S13.8 9 12 9z" }));
                break;
            case "lantern":
                svg.appendChild(createSvgElement("path", { d: "M9 6h6M8.5 9h7l1 8h-9Z" }));
                svg.appendChild(createSvgElement("path", { d: "M12 3v3M10 19h4M12 12v2" }));
                break;
            case "antenna":
                svg.appendChild(createSvgElement("path", { d: "M12 11v9M8.5 20h7" }));
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "10", r: "1.4", fill: "currentColor" }));
                svg.appendChild(createSvgElement("path", { d: "M7.8 6.5a6 6 0 0 1 8.4 0M5.2 4a9.5 9.5 0 0 1 13.6 0" }));
                break;
            case "weather-cloud":
                svg.appendChild(createSvgElement("circle", { cx: "8.2", cy: "9.2", r: "2.5" }));
                svg.appendChild(createSvgElement("path", { d: "M8.2 4.5v1.1M4.5 9.2H3.4M5.6 6.6l-.8-.8M10.8 6.6l.8-.8" }));
                svg.appendChild(createSvgElement("path", { d: "M8.5 18.5h8.2a3.3 3.3 0 0 0 .4-6.6 4.7 4.7 0 0 0-9-1.1 3.6 3.6 0 0 0 .4 7.7Z" }));
                break;
            case "trash-erase":
                svg.appendChild(createSvgElement("path", { d: "M4.5 7h15M9.5 4h5M7 7l1 12.5a1.5 1.5 0 0 0 1.5 1.4h5a1.5 1.5 0 0 0 1.5-1.4L17 7" }));
                svg.appendChild(createSvgElement("path", { d: "M10.2 10.5v6M13.8 10.5v6" }));
                break;
            case "edit-pencil":
                svg.appendChild(createSvgElement("path", { d: "M4.5 19.5l3.6-.8L18.4 8.4a1.8 1.8 0 0 0 0-2.6l-.2-.2a1.8 1.8 0 0 0-2.6 0L5.3 15.9Z" }));
                svg.appendChild(createSvgElement("path", { d: "M13.8 7.4l2.8 2.8" }));
                break;
            case "reset-refresh":
                svg.appendChild(createSvgElement("path", { d: "M4.5 12a7.5 7.5 0 0 1 13.2-4.8L19.5 9" }));
                svg.appendChild(createSvgElement("path", { d: "M19.5 4.8V9h-4.2" }));
                svg.appendChild(createSvgElement("path", { d: "M19.5 12a7.5 7.5 0 0 1-13.2 4.8L4.5 15" }));
                svg.appendChild(createSvgElement("path", { d: "M4.5 19.2V15h4.2" }));
                break;
            case "link-source":
                svg.appendChild(createSvgElement("path", { d: "M9.5 14.5l5-5" }));
                svg.appendChild(createSvgElement("path", { d: "M10.8 7.5l1.6-1.6a3.5 3.5 0 1 1 5 5l-1.6 1.6" }));
                svg.appendChild(createSvgElement("path", { d: "M13.2 16.5l-1.6 1.6a3.5 3.5 0 0 1-5-5l1.6-1.6" }));
                break;
            case "cancel-x":
                svg.appendChild(createSvgElement("path", { d: "M6 6l12 12M18 6L6 18" }));
                break;
            case "santa-account":
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "11.5", r: "3.2" }));
                svg.appendChild(createSvgElement("path", { d: "M6.5 19.5a5.5 5.5 0 0 1 11 0" }));
                svg.appendChild(createSvgElement("path", { d: "M8.8 8.2L12 4l3.2 4.2" }));
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "3.5", r: "1", fill: "currentColor" }));
                break;
            case "cloud-check":
                svg.appendChild(createSvgElement("path", { d: "M7.5 18.5h9.2a3.3 3.3 0 0 0 .5-6.5 4.8 4.8 0 0 0-9.2-1.2 3.5 3.5 0 0 0-.5 7.7Z" }));
                svg.appendChild(createSvgElement("path", { d: "M9.5 14l1.8 1.8 3.5-3.6" }));
                break;
            case "clock-wait":
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "12", r: "8" }));
                svg.appendChild(createSvgElement("path", { d: "M12 7.5V12l3 1.8" }));
                break;
            case "shield-admin":
                svg.appendChild(createSvgElement("path", { d: "M12 3.5l7 3v5c0 4.2-2.9 7.5-7 9-4.1-1.5-7-4.8-7-9v-5Z" }));
                svg.appendChild(createSvgElement("path", { d: "M9.5 12l1.8 1.8 3.4-3.6" }));
                break;
            case "snow-lock":
                svg.appendChild(createSvgElement("path", { d: "M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9" }));
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "12", r: "3.2", fill: "#0b1a36" }));
                break;
            case "naughty-seal":
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "12", r: "8.5" }));
                svg.appendChild(createSvgElement("path", { d: "M8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6" }));
                break;
            case "warning-shield":
                svg.appendChild(createSvgElement("path", { d: "M12 3.5l7 3v5c0 4.2-2.9 7.5-7 9-4.1-1.5-7-4.8-7-9v-5Z" }));
                svg.appendChild(createSvgElement("path", { d: "M12 8.5v4.5M12 16v.2" }));
                break;
            default:
                svg.appendChild(createSvgElement("circle", { cx: "12", cy: "12", r: "6" }));
                break;
        }
        return svg;
    }

    function buildCinematicBanCrestSvg(banType) {
        const svg = createSvgElement("svg", {
            viewBox: "0 0 80 80",
            fill: "none",
            class: "polar-ban-crest-svg",
            "aria-hidden": "true",
        });
        if (banType === "warning") {
            svg.appendChild(createSvgElement("circle", { cx: "40", cy: "40", r: "33", stroke: "#f59e0b", "stroke-width": "2.2", fill: "rgba(180, 83, 9, 0.34)" }));
            svg.appendChild(createSvgElement("path", { d: "M40 16L62 56H18Z", fill: "rgba(225, 29, 72, 0.28)", stroke: "#fde047", "stroke-width": "2.4", "stroke-linejoin": "round" }));
            svg.appendChild(createSvgElement("path", { d: "M40 29v13", stroke: "#fffbeb", "stroke-width": "3.4", "stroke-linecap": "round" }));
            svg.appendChild(createSvgElement("circle", { cx: "40", cy: "48.5", r: "2.2", fill: "#fde047" }));
            return svg;
        }
        if (banType === "perm_ban") {
            svg.appendChild(createSvgElement("circle", { cx: "40", cy: "40", r: "32", stroke: "#fb7185", "stroke-width": "2.4", fill: "rgba(159, 18, 57, 0.35)" }));
            svg.appendChild(createSvgElement("circle", { cx: "40", cy: "40", r: "25", stroke: "#fde047", "stroke-width": "1.2", "stroke-dasharray": "4 3" }));
            svg.appendChild(createSvgElement("path", { d: "M27 27l26 26M53 27L27 53", stroke: "#fda4af", "stroke-width": "3.4", "stroke-linecap": "round" }));
            svg.appendChild(createSvgElement("path", { d: "M40 12l2.5 5 5 2.5-5 2.5-2.5 5-2.5-5-5-2.5 5-2.5Z", fill: "#fde047" }));
            return svg;
        }
        svg.appendChild(createSvgElement("path", { d: "M40 8v64M12 24l56 32M68 24L12 56", stroke: "#7dd3fc", "stroke-width": "2.4", "stroke-linecap": "round" }));
        svg.appendChild(createSvgElement("path", { d: "M33 14l7 6 7-6M33 66l7-6 7 6M15 32l8-2-2-8M65 48l-8 2 2 8", stroke: "#bae6fd", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round" }));
        svg.appendChild(createSvgElement("rect", { x: "30", y: "34", width: "20", height: "16", rx: "4", fill: "#0c2342", stroke: "#e0f2fe", "stroke-width": "2.2" }));
        svg.appendChild(createSvgElement("path", { d: "M34 34v-4a6 6 0 0 1 12 0v4", stroke: "#e0f2fe", "stroke-width": "2.2", "stroke-linecap": "round" }));
        svg.appendChild(createSvgElement("circle", { cx: "40", cy: "42", r: "2.2", fill: "#7dd3fc" }));
        return svg;
    }

    function setIconLabel(el, iconName, text, sizeClass = "") {
        if (!el) return;
        el.replaceChildren();
        if (iconName) {
            el.appendChild(buildUiIconSvg(iconName, sizeClass));
        }
        const span = document.createElement("span");
        span.className = "ui-icon-text";
        span.textContent = text;
        el.appendChild(span);
    }

    function buildSantaSearchSvg() {
        const svg = createSvgElement("svg", {
            viewBox: "0 0 96 62",
            fill: "none",
            class: "santa-search-svg",
            "aria-hidden": "true",
        });

        // 1. 右側のインターネット地球儀（North Pole Cyber Globe）
        const globeGroup = createSvgElement("g", {});
        globeGroup.appendChild(
            createSvgElement("circle", {
                cx: "68",
                cy: "34",
                r: "19",
                fill: "rgba(14, 116, 144, 0.32)",
                stroke: "#38BDF8",
                "stroke-width": "1.5",
            })
        );
        const orbitRing = createSvgElement("g", { class: "cyber-globe-ring" });
        orbitRing.appendChild(
            createSvgElement("ellipse", {
                cx: "68",
                cy: "34",
                rx: "19",
                ry: "7.5",
                stroke: "rgba(253, 230, 138, 0.72)",
                "stroke-width": "1.1",
                "stroke-dasharray": "3 2",
            })
        );
        orbitRing.appendChild(
            createSvgElement("ellipse", {
                cx: "68",
                cy: "34",
                rx: "7.5",
                ry: "19",
                stroke: "rgba(125, 211, 252, 0.72)",
                "stroke-width": "1.1",
            })
        );
        globeGroup.appendChild(orbitRing);
        // ネット上の検索ヒット点＋クリスマスの雪結晶・ツリー飾りのきらめき
        globeGroup.appendChild(createSvgElement("circle", { cx: "62", cy: "28", r: "2.4", fill: "#FDE68A", class: "search-spark" }));
        globeGroup.appendChild(createSvgElement("circle", { cx: "74", cy: "39", r: "2.2", fill: "#34D399", class: "search-spark search-spark--delay" }));
        globeGroup.appendChild(createSvgElement("circle", { cx: "73", cy: "25", r: "1.9", fill: "#FB7185", class: "search-spark" }));
        svg.appendChild(globeGroup);

        // 舞い降りるクリスマスの雪結晶 & 星
        svg.appendChild(
            createSvgElement("path", {
                class: "santa-search-snow",
                d: "M47 10v6M44 13h6M45 11l4 4M49 11l-4 4",
                stroke: "#E0F2FE",
                "stroke-width": "1.2",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(
            createSvgElement("path", {
                class: "santa-search-snow santa-search-snow--delay",
                d: "M88 12v5M85.5 14.5h5",
                stroke: "#FDE68A",
                "stroke-width": "1.3",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(createSvgElement("circle", { cx: "41", cy: "21", r: "1.4", fill: "#BAE6FD", class: "santa-search-snow" }));

        // 2. 左側のサンタクロース（体・顔・ひげ・赤い服・帽子）
        const santa = createSvgElement("g", { class: "santa-actor" });
        // 赤いコート
        santa.appendChild(
            createSvgElement("path", {
                d: "M11 54 C11 40 35 40 35 54 Z",
                fill: "#E11D48",
                stroke: "#FFFDF9",
                "stroke-width": "1.4",
            })
        );
        // 顔
        santa.appendChild(createSvgElement("circle", { cx: "23", cy: "30", r: "9.5", fill: "#FDE2C8" }));
        santa.appendChild(createSvgElement("circle", { cx: "26.5", cy: "29", r: "1.2", fill: "#1E293B" }));
        santa.appendChild(createSvgElement("circle", { cx: "28", cy: "31", r: "1.9", fill: "#FB7185", opacity: "0.75" }));
        // ひげ
        santa.appendChild(
            createSvgElement("path", {
                d: "M13.5 31 C13.5 41 18.5 45 24 45 C29.5 45 33 40 32.5 31 C29 34 25 33 23 32 C19 33 16 34 13.5 31 Z",
                fill: "#FFFDF9",
            })
        );
        // 帽子
        santa.appendChild(
            createSvgElement("path", {
                d: "M13 24 C15 12 26 9 34 14 C32 17 32 20 34 22 L33 24 Z",
                fill: "#E11D48",
            })
        );
        santa.appendChild(createSvgElement("circle", { cx: "35.5", cy: "14.5", r: "3.1", fill: "#FFFDF9" }));
        santa.appendChild(createSvgElement("rect", { x: "12.5", y: "22", width: "21.5", height: "4.4", rx: "2.2", fill: "#FFFDF9" }));
        svg.appendChild(santa);

        // 3. サンタが持つ黄金の虫眼鏡（地球儀の上を探索スキャン）
        const magnifier = createSvgElement("g", { class: "santa-magnifier" });
        magnifier.appendChild(
            createSvgElement("line", {
                x1: "36",
                y1: "40",
                x2: "49",
                y2: "33",
                stroke: "#FDE68A",
                "stroke-width": "2.6",
                "stroke-linecap": "round",
            })
        );
        magnifier.appendChild(
            createSvgElement("circle", {
                cx: "56",
                cy: "29",
                r: "8.2",
                fill: "rgba(186, 230, 253, 0.25)",
                stroke: "#FDE68A",
                "stroke-width": "2.2",
            })
        );
        // レンズ内のキラキラ反射
        magnifier.appendChild(
            createSvgElement("path", {
                d: "M53 25 A4 4 0 0 1 59 26",
                stroke: "#FFFFFF",
                "stroke-width": "1.3",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(magnifier);

        return svg;
    }

    function buildSantaBookSvg() {
        const svg = createSvgElement("svg", {
            class: "santa-book-svg",
            viewBox: "0 0 96 60",
            fill: "none",
            "aria-hidden": "true",
        });

        // 1. 温かいランタンの灯り（右側）
        const lanternGlow = createSvgElement("g", { class: "santa-lantern-glow" });
        lanternGlow.appendChild(
            createSvgElement("circle", {
                cx: "76",
                cy: "25",
                r: "15",
                fill: "rgba(251, 191, 36, 0.22)",
            })
        );
        lanternGlow.appendChild(
            createSvgElement("circle", {
                cx: "76",
                cy: "25",
                r: "8.5",
                fill: "rgba(253, 230, 138, 0.36)",
            })
        );
        svg.appendChild(lanternGlow);

        // ランタン本体と吊り下げ金具
        svg.appendChild(
            createSvgElement("path", {
                d: "M76 6 L76 14",
                stroke: "#FDE68A",
                "stroke-width": "1.6",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(
            createSvgElement("rect", {
                x: "70",
                y: "15",
                width: "12",
                height: "17",
                rx: "3",
                fill: "rgba(251, 191, 36, 0.34)",
                stroke: "#FDE68A",
                "stroke-width": "1.6",
            })
        );
        svg.appendChild(
            createSvgElement("path", {
                d: "M76 20 Q79 24 76 28 Q73 24 76 20 Z",
                fill: "#FEF08A",
            })
        );

        // 舞い上がる金色のぬくもり光粒
        svg.appendChild(
            createSvgElement("circle", {
                class: "book-spark",
                cx: "56",
                cy: "18",
                r: "2",
                fill: "#FDE68A",
            })
        );
        svg.appendChild(
            createSvgElement("circle", {
                class: "book-spark book-spark--delay",
                cx: "65",
                cy: "13",
                r: "1.6",
                fill: "#FDA4AF",
            })
        );

        // 2. 開かれたサンタの羊皮紙の本（北極書庫）
        const bookGroup = createSvgElement("g", { class: "santa-book-pages" });
        bookGroup.appendChild(
            createSvgElement("path", {
                d: "M38 38 Q50 32 62 38 L62 50 Q50 45 38 50 Z",
                fill: "#FFFBEB",
                stroke: "#F59E0B",
                "stroke-width": "1.4",
            })
        );
        bookGroup.appendChild(
            createSvgElement("path", {
                d: "M50 35 L50 47",
                stroke: "#D97706",
                "stroke-width": "1.4",
            })
        );
        bookGroup.appendChild(
            createSvgElement("line", {
                x1: "41",
                y1: "41",
                x2: "47",
                y2: "39.5",
                stroke: "#B45309",
                "stroke-width": "1.1",
                "stroke-linecap": "round",
            })
        );
        bookGroup.appendChild(
            createSvgElement("line", {
                x1: "53",
                y1: "39.5",
                x2: "59",
                y2: "41",
                stroke: "#B45309",
                "stroke-width": "1.1",
                "stroke-linecap": "round",
            })
        );
        // しおりリボン
        bookGroup.appendChild(
            createSvgElement("path", {
                d: "M53 46 L53 54 L55.5 52 L58 54 L58 47",
                fill: "#E11D48",
            })
        );
        svg.appendChild(bookGroup);

        // 3. 読書・寄り添いながらうなずくサンタさん
        const reader = createSvgElement("g", { class: "santa-reader" });
        reader.appendChild(
            createSvgElement("path", {
                d: "M9 52 C9 39 37 39 37 52 Z",
                fill: "#E11D48",
            })
        );
        reader.appendChild(createSvgElement("circle", { cx: "23", cy: "31", r: "8.8", fill: "#FDE2C8" }));
        reader.appendChild(createSvgElement("circle", { cx: "25.5", cy: "29.5", r: "1.1", fill: "#1E293B" }));
        reader.appendChild(
            createSvgElement("path", {
                d: "M13.5 31 C13.5 41 18.5 45 24 45 C29.5 45 33 40 32.5 31 C29 34 25 33 23 32 C19 33 16 34 13.5 31 Z",
                fill: "#FFFDF9",
            })
        );
        reader.appendChild(
            createSvgElement("path", {
                d: "M13 24 C15 12 26 9 34 14 C32 17 32 20 34 22 L33 24 Z",
                fill: "#E11D48",
            })
        );
        reader.appendChild(createSvgElement("circle", { cx: "35.5", cy: "14.5", r: "3.1", fill: "#FFFDF9" }));
        reader.appendChild(createSvgElement("rect", { x: "12.5", y: "22", width: "21.5", height: "4.4", rx: "2.2", fill: "#FFFDF9" }));
        svg.appendChild(reader);

        // 4. 金色の羽ペン（言葉を書き留め・考え中）
        const quill = createSvgElement("g", { class: "santa-quill" });
        quill.appendChild(
            createSvgElement("path", {
                d: "M54 39 L63 23 C65 25 65 29 61 34 L54 39 Z",
                fill: "#FDE68A",
                stroke: "#F59E0B",
                "stroke-width": "1.1",
            })
        );
        quill.appendChild(
            createSvgElement("line", {
                x1: "54",
                y1: "39",
                x2: "61",
                y2: "27",
                stroke: "#FFFBEB",
                "stroke-width": "1",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(quill);

        return svg;
    }

    function buildPolarCompassSvg() {
        const svg = createSvgElement("svg", {
            class: "santa-compass-svg",
            viewBox: "0 0 96 60",
            fill: "none",
            "aria-hidden": "true",
        });

        svg.appendChild(
            createSvgElement("circle", {
                cx: "48",
                cy: "30",
                r: "21",
                fill: "rgba(16, 185, 129, 0.12)",
                stroke: "rgba(110, 231, 183, 0.55)",
                "stroke-width": "1.6",
            })
        );
        svg.appendChild(
            createSvgElement("circle", {
                cx: "48",
                cy: "30",
                r: "14.5",
                stroke: "rgba(253, 230, 138, 0.45)",
                "stroke-width": "1",
                "stroke-dasharray": "3 3",
            })
        );
        // 方位の星ポイント
        svg.appendChild(
            createSvgElement("path", {
                d: "M48 7 L50.2 14 L48 16 L45.8 14 Z M48 53 L50.2 46 L48 44 L45.8 46 Z M25 30 L32 27.8 L34 30 L32 32.2 Z M71 30 L64 27.8 L62 30 L64 32.2 Z",
                fill: "#A7F3D0",
            })
        );

        const needle = createSvgElement("g", { class: "compass-needle" });
        needle.appendChild(
            createSvgElement("path", {
                d: "M48 15 L52 30 L48 33 L44 30 Z",
                fill: "#FDE68A",
            })
        );
        needle.appendChild(
            createSvgElement("path", {
                d: "M48 45 L51.5 30 L48 28 L44.5 30 Z",
                fill: "#E11D48",
            })
        );
        needle.appendChild(createSvgElement("circle", { cx: "48", cy: "30", r: "2.4", fill: "#FFFBEB" }));
        svg.appendChild(needle);

        return svg;
    }

    function buildPolarRelaySvg() {
        const svg = createSvgElement("svg", {
            class: "santa-relay-svg",
            viewBox: "0 0 96 60",
            fill: "none",
            "aria-hidden": "true",
        });

        svg.appendChild(
            createSvgElement("path", {
                class: "relay-wave relay-wave--outer",
                d: "M24 27 A28 28 0 0 1 72 27",
                stroke: "#FB923C",
                "stroke-width": "2.2",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(
            createSvgElement("path", {
                class: "relay-wave relay-wave--mid",
                d: "M31 33 A20 20 0 0 1 65 33",
                stroke: "#FDE68A",
                "stroke-width": "2.4",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(
            createSvgElement("path", {
                class: "relay-wave",
                d: "M38 39 A12 12 0 0 1 58 39",
                stroke: "#FFFBEB",
                "stroke-width": "2.6",
                "stroke-linecap": "round",
            })
        );
        svg.appendChild(createSvgElement("circle", { cx: "48", cy: "46", r: "3.4", fill: "#FDBA74" }));
        return svg;
    }

    function buildSantaRethinkSvg() {
        const svg = createSvgElement("svg", {
            class: "santa-rethink-svg",
            viewBox: "0 0 96 60",
            fill: "none",
            "aria-hidden": "true",
        });

        // 1. 右側：星付きクリスマスツリーと魔法の回転オーラ（再思考・深掘り演出）
        svg.appendChild(
            createSvgElement("circle", {
                class: "rethink-magic-ring",
                cx: "73",
                cy: "38",
                r: "18",
                stroke: "rgba(253, 230, 138, 0.35)",
                "stroke-width": "1.2",
                "stroke-dasharray": "4 3",
            })
        );
        svg.appendChild(
            createSvgElement("polygon", {
                points: "73,19 59,44 87,44",
                fill: "#065F46",
                stroke: "#34D399",
                "stroke-width": "1.2",
            })
        );
        svg.appendChild(
            createSvgElement("polygon", {
                points: "73,27 56,52 90,52",
                fill: "#047857",
                stroke: "rgba(110, 231, 183, 0.7)",
                "stroke-width": "1.2",
            })
        );
        svg.appendChild(createSvgElement("rect", { x: "70", y: "52", width: "6", height: "5", rx: "1", fill: "#92400E" }));
        // オーナメント
        svg.appendChild(createSvgElement("circle", { cx: "68", cy: "37", r: "2.1", fill: "#FB7185" }));
        svg.appendChild(createSvgElement("circle", { cx: "78", cy: "42", r: "2.1", fill: "#38BDF8" }));
        svg.appendChild(createSvgElement("circle", { cx: "65", cy: "48", r: "2.2", fill: "#FDE047" }));
        svg.appendChild(createSvgElement("circle", { cx: "80", cy: "49", r: "2.0", fill: "#FB7185" }));
        // ツリー頂上の輝く星
        svg.appendChild(
            createSvgElement("path", {
                class: "rethink-tree-star",
                d: "M73 10l1.6 3.7L78 15l-3.4 1.3L73 20l-1.6-3.7L68 15l3.4-1.3Z",
                fill: "#FDE047",
            })
        );

        // 2. 浮かび上がる金色のひらめき星屑（考え直し中）
        svg.appendChild(
            createSvgElement("path", {
                class: "rethink-thought-orb",
                d: "M48 14l1.2 2.8 2.8 1.2-2.8 1.2L48 22l-1.2-2.8-2.8-1.2 2.8-1.2Z",
                fill: "#FDE68A",
            })
        );
        svg.appendChild(
            createSvgElement("circle", {
                class: "rethink-thought-orb rethink-thought-orb--delay",
                cx: "55",
                cy: "28",
                r: "2.2",
                fill: "#BAE6FD",
            })
        );
        svg.appendChild(
            createSvgElement("circle", {
                class: "rethink-thought-orb",
                cx: "43",
                cy: "26",
                r: "1.8",
                fill: "#FDA4AF",
            })
        );

        // 3. 左側：じっくり思案するサンタさん
        const santaRethink = createSvgElement("g", { class: "santa-rethink-actor" });
        santaRethink.appendChild(
            createSvgElement("path", {
                d: "M10 53 C10 40 36 40 36 53 Z",
                fill: "#BE123C",
                stroke: "#FFFDF9",
                "stroke-width": "1.3",
            })
        );
        santaRethink.appendChild(createSvgElement("circle", { cx: "23", cy: "31", r: "9", fill: "#FDE2C8" }));
        santaRethink.appendChild(createSvgElement("circle", { cx: "26", cy: "29.5", r: "1.2", fill: "#1E293B" }));
        santaRethink.appendChild(
            createSvgElement("path", {
                d: "M14 31 C14 41 18.5 45 23.5 45 C29 45 32.5 40 32 31 C28.5 34 25 33 23 32 C19.5 33 16.5 34 14 31 Z",
                fill: "#FFFDF9",
            })
        );
        santaRethink.appendChild(
            createSvgElement("path", {
                d: "M13 24 C15 12 26 9 34 14 C32 17 32 20 34 22 L33 24 Z",
                fill: "#E11D48",
            })
        );
        santaRethink.appendChild(createSvgElement("circle", { cx: "35.5", cy: "14.5", r: "3.1", fill: "#FFFDF9" }));
        santaRethink.appendChild(createSvgElement("rect", { x: "12.5", y: "22", width: "21.5", height: "4.4", rx: "2.2", fill: "#FFFDF9" }));
        svg.appendChild(santaRethink);

        return svg;
    }

    function buildSantaMinuteWaitSvg() {
        const svg = createSvgElement("svg", {
            class: "santa-cooldown-svg",
            viewBox: "0 0 132 84",
            fill: "none",
            "aria-hidden": "true",
        });

        // 1. 夜空の瞬く星々
        for (const [cx, cy, r, fill] of [
            [16, 13, 1.1, "#FDE68A"],
            [33, 9, 0.85, "#E0F2FE"],
            [56, 15, 1, "#FEF08A"],
            [74, 11, 0.9, "#FFFFFF"],
            [117, 13, 1.15, "#FDE68A"],
            [122, 31, 0.85, "#BAE6FD"],
        ]) {
            svg.appendChild(createSvgElement("circle", { cx, cy, r, fill, opacity: "0.9" }));
        }

        // 2. 北極オーロラのゆらめきリボン
        svg.appendChild(
            createSvgElement("path", {
                class: "cooldown-aurora",
                d: "M-4 28 C18 14, 42 30, 68 18 C92 7, 114 22, 136 12 L136 27 C114 34, 90 22, 66 31 C42 40, 18 26, -4 37 Z",
                fill: "rgba(52, 211, 153, 0.24)",
            })
        );
        svg.appendChild(
            createSvgElement("path", {
                class: "cooldown-aurora",
                d: "M6 21 C34 10, 56 24, 84 14 C104 7, 118 17, 136 9 L136 16 C116 24, 100 15, 82 22 C54 32, 32 19, 6 29 Z",
                fill: "rgba(56, 189, 248, 0.2)",
            })
        );

        // 3. 満月とやわらかな月光ハロー
        const moonHalo = createSvgElement("g", { class: "cooldown-moon-halo" });
        moonHalo.appendChild(createSvgElement("circle", { cx: "100", cy: "21", r: "15", fill: "rgba(254, 240, 138, 0.14)" }));
        moonHalo.appendChild(createSvgElement("circle", { cx: "100", cy: "21", r: "10", fill: "rgba(254, 243, 199, 0.24)" }));
        svg.appendChild(moonHalo);
        svg.appendChild(createSvgElement("circle", { cx: "100", cy: "21", r: "6.4", fill: "#FEF3C7" }));

        // 4. 遠景の雪山
        svg.appendChild(
            createSvgElement("path", {
                d: "M0 64 L22 44 L44 58 L69 39 L94 56 L116 42 L132 54 L132 84 L0 84 Z",
                fill: "#102846",
            })
        );
        svg.appendChild(
            createSvgElement("path", {
                d: "M69 39 L76 47 L71 46 L68 50 L63 46 Z",
                fill: "#CBD5E1",
                opacity: "0.75",
            })
        );

        // 5. 夜空を駆けるサンタさんのソリ＆トナカイ編隊
        const sleighGroup = createSvgElement("g", { class: "cooldown-sleigh-group" });
        // キラキラ光の軌跡
        sleighGroup.appendChild(
            createSvgElement("path", {
                class: "cooldown-sleigh-trail",
                d: "M-8 29 Q4 28 14 26",
                stroke: "#FDE68A",
                "stroke-width": "1.2",
                "stroke-dasharray": "2 2.4",
                "stroke-linecap": "round",
            })
        );
        // ソリ本体＆ランナー
        sleighGroup.appendChild(
            createSvgElement("path", {
                d: "M12 28 Q20 31 28 28 Q31 27 32 24",
                stroke: "#FDE68A",
                "stroke-width": "1.3",
                "stroke-linecap": "round",
            })
        );
        sleighGroup.appendChild(
            createSvgElement("path", {
                d: "M13 26 L12 20 Q17 17 20 21 L26 21 L28 26 Z",
                fill: "#E11D48",
                stroke: "#FDE68A",
                "stroke-width": "0.8",
            })
        );
        // サンタ帽子
        sleighGroup.appendChild(createSvgElement("circle", { cx: "21", cy: "18.5", r: "2.3", fill: "#FDE2C8" }));
        sleighGroup.appendChild(createSvgElement("path", { d: "M18.5 17.5 L21 13.5 L23.5 17.5 Z", fill: "#E11D48" }));
        // 手綱と2頭のトナカイ
        sleighGroup.appendChild(
            createSvgElement("line", {
                x1: "26",
                y1: "22",
                x2: "47",
                y2: "19",
                stroke: "rgba(253, 230, 138, 0.72)",
                "stroke-width": "0.8",
            })
        );
        for (const rx of [35, 45]) {
            sleighGroup.appendChild(createSvgElement("ellipse", { cx: String(rx), cy: "22", rx: "3.4", ry: "1.9", fill: "#92400E" }));
            sleighGroup.appendChild(createSvgElement("circle", { cx: String(rx + 3.4), cy: "19.5", r: "1.6", fill: "#B45309" }));
            sleighGroup.appendChild(createSvgElement("path", { d: `M${rx + 3} 18 L${rx + 2} 15.2 M${rx + 3.6} 18 L${rx + 4.8} 15.5`, stroke: "#FDE68A", "stroke-width": "0.8", "stroke-linecap": "round" }));
        }
        // 先頭ルドルフの赤い光
        sleighGroup.appendChild(createSvgElement("circle", { class: "cooldown-reindeer-nose", cx: "50.3", cy: "19.5", r: "1.4", fill: "#FB7185" }));
        svg.appendChild(sleighGroup);

        // 6. 中景のもみの木林＆手前の雪丘
        svg.appendChild(
            createSvgElement("path", {
                d: "M0 70 Q36 58 76 66 Q106 72 132 63 L132 84 L0 84 Z",
                fill: "#0F2F3B",
            })
        );
        svg.appendChild(
            createSvgElement("path", {
                d: "M0 74 Q44 65 86 73 Q112 77 132 70 L132 84 L0 84 Z",
                fill: "#E2E8F0",
                opacity: "0.92",
            })
        );

        // 7. 暖炉の煙が出る雪の小屋
        // 立ち上る煙（3つずらし）
        svg.appendChild(createSvgElement("circle", { class: "cooldown-smoke", cx: "41", cy: "43", r: "2.3", fill: "rgba(226, 232, 240, 0.65)" }));
        svg.appendChild(createSvgElement("circle", { class: "cooldown-smoke cooldown-smoke--2", cx: "42", cy: "42", r: "2.7", fill: "rgba(226, 232, 240, 0.55)" }));
        svg.appendChild(createSvgElement("circle", { class: "cooldown-smoke cooldown-smoke--3", cx: "40", cy: "43", r: "2", fill: "rgba(226, 232, 240, 0.5)" }));
        // 煙突
        svg.appendChild(createSvgElement("rect", { x: "38", y: "44", width: "6", height: "10", rx: "1", fill: "#991B1B" }));
        // 小屋壁・屋根
        svg.appendChild(createSvgElement("rect", { x: "20", y: "55", width: "30", height: "18", rx: "2", fill: "#78350F", stroke: "#451A03", "stroke-width": "0.8" }));
        svg.appendChild(createSvgElement("path", { d: "M16 56 L35 42 L54 56 Z", fill: "#1E293B" }));
        svg.appendChild(createSvgElement("path", { d: "M15 56 L35 41 L55 56 L51 56 L35 44 L19 56 Z", fill: "#F8FAFC" }));
        // ドア＆温かい暖炉色の窓
        svg.appendChild(createSvgElement("rect", { x: "32", y: "62", width: "6", height: "11", rx: "1", fill: "#451A03" }));
        svg.appendChild(createSvgElement("rect", { class: "cooldown-hearth-window", x: "23", y: "60", width: "6", height: "6", rx: "1", fill: "#FDE047" }));
        svg.appendChild(createSvgElement("rect", { class: "cooldown-hearth-window", x: "41", y: "60", width: "6", height: "6", rx: "1", fill: "#FBBF24" }));

        // 8. 屋外のクリスマスツリー＆点滅ライト
        svg.appendChild(createSvgElement("rect", { x: "94", y: "66", width: "4", height: "7", fill: "#78350F" }));
        svg.appendChild(createSvgElement("path", { d: "M96 42 L85 57 L91 57 L82 67 L110 67 L101 57 L107 57 Z", fill: "#0F766E" }));
        svg.appendChild(createSvgElement("circle", { cx: "96", cy: "40.5", r: "2", fill: "#FDE047" }));
        svg.appendChild(createSvgElement("circle", { class: "cooldown-tree-bulb", cx: "93", cy: "52", r: "1.4", fill: "#FB7185" }));
        svg.appendChild(createSvgElement("circle", { class: "cooldown-tree-bulb cooldown-tree-bulb--2", cx: "100", cy: "56", r: "1.4", fill: "#FDE047" }));
        svg.appendChild(createSvgElement("circle", { class: "cooldown-tree-bulb cooldown-tree-bulb--3", cx: "90", cy: "62", r: "1.4", fill: "#38BDF8" }));
        svg.appendChild(createSvgElement("circle", { class: "cooldown-tree-bulb", cx: "101", cy: "63", r: "1.4", fill: "#FDE047" }));

        // 9. 奥行きある3層パララックス降雪
        const farSnow = createSvgElement("g", { class: "cooldown-snow-far" });
        for (const [cx, cy] of [[12, 8], [38, 18], [62, 6], [88, 16], [112, 10], [126, 22]]) {
            farSnow.appendChild(createSvgElement("circle", { cx, cy, r: "0.9", fill: "#E2E8F0", opacity: "0.7" }));
        }
        const midSnow = createSvgElement("g", { class: "cooldown-snow-mid" });
        for (const [cx, cy] of [[24, 14], [52, 24], [78, 12], [105, 26], [14, 30]]) {
            midSnow.appendChild(createSvgElement("circle", { cx, cy, r: "1.2", fill: "#F8FAFC", opacity: "0.85" }));
        }
        const nearSnow = createSvgElement("g", { class: "cooldown-snow-near" });
        for (const [cx, cy] of [[44, 10], [72, 20], [118, 16], [8, 22]]) {
            nearSnow.appendChild(createSvgElement("circle", { cx, cy, r: "1.6", fill: "#FFFFFF", opacity: "0.95" }));
        }
        svg.appendChild(farSnow);
        svg.appendChild(midSnow);
        svg.appendChild(nearSnow);

        return svg;
    }

    function buildBotResponsePresentation(decrypted, fallbackIntent = "general") {
        const isGrounded = Boolean(decrypted?.grounded);
        const isFromCache = Boolean(decrypted?.fromCache);
        const isCacheAssisted = Boolean(decrypted?.cacheAssisted);
        const isKnowledgeAssisted = Boolean(decrypted?.knowledgeAssisted);
        const isWeatherAssisted = Boolean(decrypted?.weatherAssisted);
        const isWeatherCurrentLocation = Boolean(decrypted?.weatherFromCurrentLocation);
        const weatherLocationSource = String(decrypted?.weatherLocationSource || "");
        const isDateTimeAssisted = Boolean(decrypted?.dateTimeAssisted);
        const cacheSource = String(decrypted?.cacheSource || (isGrounded ? "grounded" : "ai"));
        const cacheEligible = Boolean(decrypted?.cacheEligible);
        const searchAttempted = Boolean(decrypted?.searchAttempted);
        const searchDisabledReason = String(decrypted?.searchDisabledReason || "");
        const resolvedIntent = String(decrypted?.intent || fallbackIntent || "general");

        let badge = "検索なし・北極の知恵で回答";
        let badgeIcon = "book";
        if (isFromCache) {
            badge = cacheSource === "ai" ? "過去のAI回答キャッシュ" : "過去の検索キャッシュ";
            badgeIcon = "vault-cache";
        } else if (isCacheAssisted) {
            badge = "保存知識＋AIで回答";
            badgeIcon = "vault-cache";
        } else if (isWeatherAssisted) {
            badge = isWeatherCurrentLocation ? "現在地の天気＋AIで回答" : "天気予報＋AIで回答";
            badgeIcon = "weather-cloud";
        } else if (isKnowledgeAssisted) {
            badge = "北極知識パーツ＋AIで回答";
            badgeIcon = "book";
        } else if (isGrounded) {
            badge = "ネット検索で回答";
            badgeIcon = "globe-search";
        } else if (resolvedIntent === "santa_thoughts") {
            badge = "想いに寄り添って回答";
            badgeIcon = "heart-mail";
        } else if (resolvedIntent === "greeting") {
            badge = "サンタからのご挨拶";
            badgeIcon = "tree-star";
        }

        let searchFooterText = "ネット検索：していません（検索API未消費・AIのみで回答）";
        let searchFooterIcon = "book";
        let searchFooterClass = "msg-search-footer--local";
        if (isFromCache) {
            searchFooterText =
                cacheSource === "ai"
                    ? "AI回答キャッシュ：保存済みデータから回答（API未消費）"
                    : "ネット検索：保存済みキャッシュから回答（API未消費）";
            searchFooterIcon = "vault-cache";
            searchFooterClass = "msg-search-footer--used";
        } else if (isCacheAssisted) {
            searchFooterText =
                cacheSource === "ai"
                    ? "保存済み知識データをもとにAIが会話に合わせて構成（検索API未消費）"
                    : "保存済みWeb検索知識をもとにAIが会話に合わせて再構成（再検索なし）";
            searchFooterIcon = "vault-cache";
            searchFooterClass = "msg-search-footer--used";
        } else if (isWeatherAssisted) {
            searchFooterText = isWeatherCurrentLocation
                ? weatherLocationSource === "browser_geolocation"
                    ? "現在地（位置情報）＋ Open-Meteo 天気データで回答（検索API未消費）"
                    : "Open-Meteo 現在地周辺天気データをもとに回答（検索API未消費）"
                : "Open-Meteo 無料天気データをもとに回答（検索API未消費）";
            searchFooterIcon = "weather-cloud";
            searchFooterClass = "msg-search-footer--local";
        } else if (isKnowledgeAssisted) {
            searchFooterText = "北極知識パーツをもとにAIが整合確認して回答（検索API未消費）";
            searchFooterIcon = "book";
            searchFooterClass = "msg-search-footer--local";
        } else if (isGrounded) {
            searchFooterText = "ネット検索：実施しました（最新情報をもとに回答）";
            searchFooterIcon = "globe-search";
            searchFooterClass = "msg-search-footer--used";
        } else if (searchAttempted) {
            searchFooterText = "ネット検索：試行しましたが上限・混雑のため検索なしで回答";
            searchFooterIcon = "search-pause";
            searchFooterClass = "msg-search-footer--attempted";
        } else if (searchDisabledReason === "toggle_off") {
            searchFooterText = "ネット検索：OFF設定（検索API未消費・AIのみで回答）";
            searchFooterIcon = "search-pause";
        } else if (searchDisabledReason === "user_directive") {
            searchFooterText = "ネット検索：ご指示により検索せずAIのみで回答";
            searchFooterIcon = "search-pause";
        }

        return {
            badge,
            badgeIcon,
            isGrounded,
            fromCache: isFromCache,
            cacheAssisted: isCacheAssisted,
            knowledgeAssisted: isKnowledgeAssisted,
            weatherAssisted: isWeatherAssisted,
            dateTimeAssisted: isDateTimeAssisted,
            cacheSource,
            cacheEligible,
            isEmpathy: !isGrounded && !isFromCache && !isCacheAssisted && resolvedIntent === "santa_thoughts",
            isLocal: !isGrounded && !isFromCache && !isCacheAssisted && resolvedIntent !== "santa_thoughts",
            searchQueries: Array.isArray(decrypted?.searchQueries) ? decrypted.searchQueries : [],
            searchSources: normalizeSearchSources(decrypted?.searchSources),
            searchFooterText,
            searchFooterIcon,
            searchFooterClass,
        };
    }

    function normalizeSearchSources(rawSources) {
        if (!Array.isArray(rawSources)) return [];
        const normalized = [];
        const seen = new Set();
        for (const item of rawSources) {
            const rawUrl = typeof item?.url === "string" ? item.url.trim() : "";
            if (!rawUrl) continue;
            try {
                const parsed = new URL(rawUrl);
                if (parsed.protocol !== "https:" && parsed.protocol !== "http:") continue;
                const cleanUrl = parsed.toString();
                if (seen.has(cleanUrl)) continue;
                seen.add(cleanUrl);
                const domain = (
                    typeof item?.domain === "string" && item.domain.trim()
                        ? item.domain.trim()
                        : parsed.hostname.replace(/^www\./i, "")
                ).slice(0, 60);
                const title = (
                    typeof item?.title === "string" && item.title.trim()
                        ? item.title.trim()
                        : domain || cleanUrl
                ).slice(0, 90);
                normalized.push({ title, url: cleanUrl, domain });
            } catch {
                continue;
            }
            if (normalized.length >= 5) break;
        }
        return normalized;
    }

    function renderBubbleSourcesBlock(wrapEl, rawSources) {
        if (!wrapEl) return;
        const sources = normalizeSearchSources(rawSources);
        wrapEl.replaceChildren();
        if (sources.length === 0) {
            wrapEl.hidden = true;
            return;
        }

        wrapEl.hidden = false;
        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "msg-sources-toggle-btn";
        toggleBtn.setAttribute("aria-expanded", "false");
        setIconLabel(toggleBtn, "link-source", `引用元を表示（${sources.length}件）`, "ui-icon--sm");

        const panelEl = document.createElement("div");
        panelEl.className = "msg-sources-panel";
        panelEl.hidden = true;

        for (const src of sources) {
            const link = document.createElement("a");
            link.className = "msg-source-link";
            link.href = src.url;
            link.target = "_blank";
            link.rel = "noopener noreferrer";

            const domainSpan = document.createElement("span");
            domainSpan.className = "msg-source-link__domain";
            domainSpan.textContent = src.domain;

            const titleSpan = document.createElement("span");
            titleSpan.className = "msg-source-link__title";
            titleSpan.textContent = src.title;

            link.appendChild(domainSpan);
            link.appendChild(titleSpan);
            panelEl.appendChild(link);
        }

        toggleBtn.addEventListener("click", () => {
            const nextOpen = panelEl.hidden;
            panelEl.hidden = !nextOpen;
            toggleBtn.setAttribute("aria-expanded", String(nextOpen));
            setIconLabel(
                toggleBtn,
                "link-source",
                nextOpen ? "引用元を閉じる" : `引用元を表示（${sources.length}件）`,
                "ui-icon--sm"
            );
        });

        wrapEl.appendChild(toggleBtn);
        wrapEl.appendChild(panelEl);
    }

    function appendMessageBubble(text, sender, meta = {}) {
        if (!chatRefs) return;

        const row = document.createElement("div");
        row.className = `msg-row ${sender === "user" ? "msg-row--user" : "msg-row--bot"}`;

        const bubble = document.createElement("div");
        bubble.className = meta.isSafetyWarning ? "msg-bubble msg-bubble--safety-warning" : "msg-bubble";

        let tagEl = null;
        let qBarEl = null;
        let footerEl = null;
        let sourcesWrapEl = null;
        let versionSwitcherEl = null;
        let activeTagClass = "msg-tag";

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
                tagEl = document.createElement("span");
                activeTagClass = meta.isFallback
                    ? "msg-tag msg-tag--fallback"
                    : meta.isGrounded || meta.fromCache
                    ? "msg-tag msg-tag--grounded"
                    : meta.isEmpathy
                    ? "msg-tag msg-tag--empathy"
                    : meta.isLocal
                    ? "msg-tag msg-tag--local"
                    : "msg-tag";
                tagEl.className = activeTagClass;
                setIconLabel(tagEl, meta.badgeIcon || "", meta.badge, "ui-icon--sm");
                header.appendChild(tagEl);
            }

            bubble.appendChild(header);

            qBarEl = document.createElement("div");
            qBarEl.className = "search-queries-bar";
            if (Array.isArray(meta.searchQueries) && meta.searchQueries.length > 0) {
                for (const q of meta.searchQueries) {
                    const pill = document.createElement("span");
                    pill.className = "search-query-pill";
                    setIconLabel(pill, "query-lens", q, "ui-icon--sm");
                    qBarEl.appendChild(pill);
                }
            } else {
                qBarEl.hidden = true;
            }
            bubble.appendChild(qBarEl);

            if (meta.isSafetyWarning && meta.warningInfo) {
                const warnPill = document.createElement("div");
                warnPill.className = "msg-warning-pill";
                setIconLabel(
                    warnPill,
                    "warning-shield",
                    `警告 ${meta.warningInfo.warningCount}/${meta.warningInfo.maxWarnings} 回目（あと${meta.warningInfo.remaining}回で凍結）`,
                    "ui-icon--sm"
                );
                bubble.appendChild(warnPill);
            }
        }

        const body = document.createElement("p");
        body.className = "msg-body";
        // XSS防止：安全な textContent のみを使用
        body.textContent = text;
        bubble.appendChild(body);

        if (sender === "bot" && meta.refreshContext) {
            versionSwitcherEl = document.createElement("div");
            versionSwitcherEl.className = "msg-version-switcher";
            versionSwitcherEl.hidden = true;
            bubble.appendChild(versionSwitcherEl);
        }

        if (sender === "bot" && meta.searchFooterText) {
            footerEl = document.createElement("div");
            footerEl.className = `msg-search-footer ${meta.searchFooterClass || "msg-search-footer--local"}`;
            setIconLabel(footerEl, meta.searchFooterIcon || "", meta.searchFooterText, "ui-icon--sm");
            bubble.appendChild(footerEl);
        }

        if (sender === "bot") {
            sourcesWrapEl = document.createElement("div");
            sourcesWrapEl.className = "msg-sources-wrap";
            renderBubbleSourcesBlock(sourcesWrapEl, meta.searchSources);
            bubble.appendChild(sourcesWrapEl);
        }

        row.appendChild(bubble);

        if (typeof meta.turnId === "number") {
            row.dataset.turnId = String(meta.turnId);
            const list = turnDomRows.get(meta.turnId) || [];
            list.push(row);
            turnDomRows.set(meta.turnId, list);
        }

        if (sender === "user" && typeof meta.turnId === "number") {
            const userActions = document.createElement("div");
            userActions.className = "msg-user-actions";

            const editBtn = document.createElement("button");
            editBtn.type = "button";
            editBtn.className = "msg-edit-btn";
            editBtn.disabled = isSending;
            editBtn.setAttribute("aria-label", "この質問を編集してやり直す");
            editBtn.setAttribute("title", "このやりとりを取り消し、質問文を入力欄に戻して編集・再送信します");
            setIconLabel(editBtn, "edit-pencil", "編集してやり直す", "ui-icon--sm");
            editBtn.addEventListener("click", () => {
                editAndRetryTurn(meta.turnId, text);
            });

            const deleteBtn = document.createElement("button");
            deleteBtn.type = "button";
            deleteBtn.className = "msg-delete-btn";
            deleteBtn.disabled = isSending;
            deleteBtn.setAttribute("aria-label", "このやりとりを削除してAIに読ませない");
            deleteBtn.setAttribute("title", "送信したメッセージと返答を履歴から削除し、次の会話でAIに読ませないようにします");
            setIconLabel(deleteBtn, "trash-erase", "削除（AIに読ませない）", "ui-icon--sm");
            deleteBtn.addEventListener("click", () => {
                deleteConversationTurn(meta.turnId);
            });
            userActions.appendChild(editBtn);
            userActions.appendChild(deleteBtn);
            row.appendChild(userActions);
            editTurnButtons.push({ btn: editBtn, turnId: meta.turnId });
            deleteTurnButtons.push({ btn: deleteBtn, turnId: meta.turnId });
        }

        if (sender === "bot" && meta.refreshContext) {
            const variants = [
                {
                    label: meta.isFallback ? "1回目（予備回線）" : "1回目（元の回答）",
                    icon: meta.isFallback
                        ? "fallback-sleigh"
                        : meta.fromCache
                        ? "vault-cache"
                        : meta.isGrounded
                        ? "globe-search"
                        : "book",
                    text,
                    badge: meta.badge || "",
                    badgeIcon: meta.badgeIcon || "",
                    tagClass: activeTagClass,
                    searchQueries: Array.isArray(meta.searchQueries) ? meta.searchQueries : [],
                    searchSources: normalizeSearchSources(meta.searchSources),
                    searchFooterText: meta.searchFooterText || "",
                    searchFooterIcon: meta.searchFooterIcon || "",
                    searchFooterClass: meta.searchFooterClass || "msg-search-footer--local",
                },
            ];
            let activeVariantIndex = 0;

            const applyVariant = (targetIndex) => {
                const chosen = variants[targetIndex];
                if (!chosen) return;
                activeVariantIndex = targetIndex;
                body.textContent = chosen.text;
                const modelEntry =
                    typeof meta.turnId === "number"
                        ? chatHistory.find((entry) => entry._turnId === meta.turnId && entry.role === "model")
                        : typeof meta.botHistoryIndex === "number" && chatHistory[meta.botHistoryIndex]?.role === "model"
                        ? chatHistory[meta.botHistoryIndex]
                        : null;
                if (modelEntry) {
                    modelEntry.parts[0].text = chosen.text;
                }
                if (tagEl && chosen.badge) {
                    tagEl.className = chosen.tagClass;
                    setIconLabel(tagEl, chosen.badgeIcon, chosen.badge, "ui-icon--sm");
                }
                if (qBarEl) {
                    qBarEl.replaceChildren();
                    if (Array.isArray(chosen.searchQueries) && chosen.searchQueries.length > 0) {
                        for (const q of chosen.searchQueries) {
                            const pill = document.createElement("span");
                            pill.className = "search-query-pill";
                            setIconLabel(pill, "query-lens", q, "ui-icon--sm");
                            qBarEl.appendChild(pill);
                        }
                        qBarEl.hidden = false;
                    } else {
                        qBarEl.hidden = true;
                    }
                }
                if (footerEl && chosen.searchFooterText) {
                    footerEl.className = `msg-search-footer ${chosen.searchFooterClass}`;
                    setIconLabel(footerEl, chosen.searchFooterIcon, chosen.searchFooterText, "ui-icon--sm");
                }
                if (sourcesWrapEl) {
                    renderBubbleSourcesBlock(sourcesWrapEl, chosen.searchSources);
                }
                if (typeof meta.turnId === "number") {
                    const savedRowMeta = chatHistory.find((entry) => entry._turnId === meta.turnId && entry.role === "model");
                    if (savedRowMeta) {
                        savedRowMeta._savedMeta = {
                            badge: chosen.badge || "",
                            badgeIcon: chosen.badgeIcon || "",
                            searchQueries: Array.isArray(chosen.searchQueries) ? chosen.searchQueries : [],
                            searchSources: normalizeSearchSources(chosen.searchSources),
                            searchFooterText: chosen.searchFooterText || "",
                            searchFooterIcon: chosen.searchFooterIcon || "",
                            searchFooterClass: chosen.searchFooterClass || "",
                        };
                    }
                    scheduleSaveCurrentConversation();
                }
                if (versionSwitcherEl) {
                    const tabButtons = [];
                    for (const child of versionSwitcherEl.children) {
                        if (child.tagName === "BUTTON") {
                            tabButtons.push(child);
                        }
                    }
                    tabButtons.forEach((tb, idx) => {
                        const isActive = idx === activeVariantIndex;
                        tb.classList.toggle("version-tab-btn--active", isActive);
                        tb.setAttribute("aria-pressed", String(isActive));
                    });
                }
            };

            const renderVersionSwitcher = () => {
                if (!versionSwitcherEl || variants.length < 2) return;
                versionSwitcherEl.replaceChildren();
                const caption = document.createElement("span");
                caption.className = "version-switcher-caption";
                caption.textContent = "選択中の回答で会話を継続:";
                versionSwitcherEl.appendChild(caption);

                variants.forEach((v, idx) => {
                    const tabBtn = document.createElement("button");
                    tabBtn.type = "button";
                    tabBtn.className =
                        idx === activeVariantIndex
                            ? "version-tab-btn version-tab-btn--active"
                            : "version-tab-btn";
                    tabBtn.setAttribute("aria-pressed", String(idx === activeVariantIndex));
                    setIconLabel(tabBtn, v.icon, v.label, "ui-icon--sm");
                    tabBtn.addEventListener("click", () => applyVariant(idx));
                    versionSwitcherEl.appendChild(tabBtn);
                });
                versionSwitcherEl.hidden = false;
            };

            const cacheBar = document.createElement("div");
            cacheBar.className = "msg-cache-bar";

            let cacheNote = null;
            if (meta.fromCache) {
                cacheNote = document.createElement("span");
                cacheNote.className = "cache-note-label";
                cacheNote.textContent =
                    meta.cacheSource === "ai"
                        ? "※過去のAI回答データから回答"
                        : "※過去の検索データから回答";
                cacheBar.appendChild(cacheNote);
            }

            let rethinkBtnRef = null;
            let refreshBtnRef = null;
            const actionButtons = [];
            const lockBarButtons = (locked) => {
                const effectiveLocked = locked || isWorkspaceReadOnlyLocked();
                for (const btn of actionButtons) {
                    if (btn.dataset.completed === "true") {
                        btn.disabled = true;
                    } else if (btn === refreshBtnRef && !webSearchEnabled) {
                        btn.disabled = true;
                    } else {
                        btn.disabled = effectiveLocked;
                    }
                }
            };

            const runBubbleAction = async ({
                button,
                loadingIcon,
                loadingLabel,
                failIcon,
                failLabel,
                extraPayload,
                initialAnimMode,
                isRefreshAction = false,
                buildVariant,
            }) => {
                if (button.disabled || isSending || isWorkspaceReadOnlyLocked() || !authSession.token || !authSession.aesKey) {
                    return;
                }
                isSending = true;
                lockBarButtons(true);
                setIconLabel(button, loadingIcon, loadingLabel, "ui-icon--sm");
                if (chatRefs) {
                    chatRefs.sendButton.disabled = true;
                    if (chatRefs.searchToggleButton) {
                        chatRefs.searchToggleButton.disabled = true;
                    }
                }

                const isRethinkAction = Boolean(extraPayload.forceRethink);
                const resolvedInitialMode =
                    initialAnimMode || (isRethinkAction ? "rethink" : "searching");
                const actionThinkingRow = createThinkingElement(
                    resolvedInitialMode,
                    meta.refreshContext?.judgment?.intent || "general",
                    { isRefreshAction: isRefreshAction || resolvedInitialMode === "searching" }
                );
                if (row.nextSibling) {
                    chatRefs.messages.insertBefore(actionThinkingRow, row.nextSibling);
                } else {
                    chatRefs.messages.appendChild(actionThinkingRow);
                }
                actionThinkingRow.scrollIntoView({ behavior: "smooth", block: "end" });
                const animStartedAt = performance.now();

                try {
                    let activeHistoryForTurn = meta.refreshContext.history;
                    let activeJudgmentForTurn = meta.refreshContext.judgment;
                    if (typeof meta.turnId === "number") {
                        const turnUserIdx = chatHistory.findIndex(
                            (entry) => entry._turnId === meta.turnId && entry.role === "user"
                        );
                        if (turnUserIdx !== -1) {
                            activeHistoryForTurn = buildRecentHistoryForApi(chatHistory.slice(0, turnUserIdx + 1));
                        }
                        if (activeJudgmentForTurn && typeof activeJudgmentForTurn === "object") {
                            activeJudgmentForTurn = {
                                ...activeJudgmentForTurn,
                                recentThoughts: getRecentThoughtTexts(meta.turnId),
                            };
                        }
                    }
                    const deviceId = await resolveOrCreateGuestDeviceId();
                    const encryptedPayload = await encryptJsonPayload(authSession.aesKey, {
                        history: activeHistoryForTurn,
                        judgment: activeJudgmentForTurn,
                        ...(accountState.accountToken ? { accountToken: accountState.accountToken } : {}),
                        ...(deviceId ? { deviceId } : {}),
                        ...(meta.refreshContext?.clientLocation
                            ? { clientLocation: meta.refreshContext.clientLocation }
                            : {}),
                        ...extraPayload,
                    });
                    const refreshed = await fetchWorkerChatStream(encryptedPayload, {
                        connectTimeoutMs: CONNECT_TIMEOUT_MS,
                        onPhase: (phaseMode, isFallback) => {
                            if (isRethinkAction && phaseMode === "local" && !isFallback) {
                                return;
                            }
                            const nextAnimMode =
                                phaseMode === "routing" ||
                                phaseMode === "searching" ||
                                phaseMode === "retrying"
                                    ? phaseMode
                                    : isRethinkAction
                                    ? "rethink"
                                    : "local";
                            setThinkingPhase(
                                actionThinkingRow,
                                nextAnimMode,
                                isFallback,
                                meta.refreshContext?.judgment?.intent || "general",
                                { isRefreshAction: isRefreshAction && nextAnimMode === "searching" }
                            );
                        },
                    });
                    const remainingDwell = 650 - (performance.now() - animStartedAt);
                    if (remainingDwell > 0) {
                        await new Promise((resolve) => setTimeout(resolve, remainingDwell));
                    }

                    if (refreshed.banned && refreshed.banInfo) {
                        applyBanLockoutState(refreshed.banInfo, { showOverlay: true });
                        return;
                    }
                    if (refreshed.warningBlocked) {
                        showSafetyWarningOverlay(refreshed.warningInfo, refreshed.replyText);
                        appendMessageBubble(refreshed.replyText, "bot", {
                            badge: "安全警告",
                            badgeIcon: "warning-shield",
                            isSafetyWarning: true,
                            warningInfo: refreshed.warningInfo,
                        });
                        setIconLabel(button, failIcon, "安全警告により制限されました", "ui-icon--sm");
                        return;
                    }

                    const newReply = refreshed.replyText;
                    const newDec = refreshed.decrypted;
                    const nextVariant = buildVariant(newReply, newDec);
                    variants.push(nextVariant);
                    if (cacheNote) {
                        cacheNote.remove();
                        cacheNote = null;
                    }
                    activeVariantIndex = variants.length - 1;
                    renderVersionSwitcher();
                    applyVariant(activeVariantIndex);
                    button.dataset.completed = "true";
                    button.disabled = true;
                } catch (err) {
                    if (err?.code === "AUTH_EXPIRED") {
                        lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
                        return;
                    }
                    setIconLabel(button, failIcon, failLabel, "ui-icon--sm");
                    button.disabled = false;
                } finally {
                    actionThinkingRow.remove();
                    isSending = false;
                    lockBarButtons(false);
                    updateCounterAndButton();
                }
            };

            const isSearchOriginated = meta.isGrounded || ((meta.fromCache || meta.cacheAssisted) && meta.cacheSource !== "ai");
            const showRethinkBtn = !meta.isFallback && !isSearchOriginated;
            const showSearchRefreshBtn = meta.isFallback || isSearchOriginated || Boolean(meta.cacheEligible);

            if (meta.isFallback) {
                const retryBtn = document.createElement("button");
                retryBtn.type = "button";
                retryBtn.className = "ai-rethink-btn fallback-retry-btn";
                setIconLabel(retryBtn, "rethink", "同じ質問をリトライする（AI再送信）", "ui-icon--sm");
                retryBtn.addEventListener("click", () =>
                    runBubbleAction({
                        button: retryBtn,
                        loadingIcon: "rethink",
                        loadingLabel: "同じ質問をAIへ再送信しています…",
                        failIcon: "warn-tri",
                        failLabel: "再試行エラー・もう一度リトライ",
                        initialAnimMode: webSearchEnabled ? "routing" : "local",
                        extraPayload: {
                            searchEnabled: webSearchEnabled,
                        },
                        buildVariant: (newReply, newDec) => {
                            setIconLabel(retryBtn, "check-spark", "リトライで回答を取得しました", "ui-icon--sm");
                            const pres = buildBotResponsePresentation(
                                newDec,
                                meta.refreshContext?.judgment?.intent || "general"
                            );
                            return {
                                label: `${variants.length + 1}回目（リトライ成功）`,
                                icon: pres.badgeIcon || "book",
                                text: newReply,
                                badge: pres.badge,
                                badgeIcon: pres.badgeIcon,
                                tagClass: pres.fromCache || pres.cacheAssisted || pres.isGrounded
                                    ? "msg-tag msg-tag--grounded"
                                    : pres.isEmpathy
                                    ? "msg-tag msg-tag--empathy"
                                    : "msg-tag msg-tag--local",
                                searchQueries: pres.searchQueries,
                                searchSources: pres.searchSources,
                                searchFooterText: pres.searchFooterText,
                                searchFooterIcon: pres.searchFooterIcon,
                                searchFooterClass: pres.searchFooterClass,
                            };
                        },
                    })
                );
                actionButtons.push(retryBtn);
                rethinkBtnRef = retryBtn;
                cacheBar.appendChild(retryBtn);
            }

            if (showRethinkBtn) {
                const rethinkBtn = document.createElement("button");
                rethinkBtn.type = "button";
                rethinkBtn.className = "ai-rethink-btn";
                setIconLabel(rethinkBtn, "rethink", "再度思考モードで考え直す（検索なし）", "ui-icon--sm");
                rethinkBtn.addEventListener("click", () =>
                    runBubbleAction({
                        button: rethinkBtn,
                        loadingIcon: "rethink",
                        loadingLabel: "思考モード（Medium）で考え直しています…",
                        failIcon: "warn-tri",
                        failLabel: "再思考に失敗・もう一度試す",
                        extraPayload: {
                            forceRethink: true,
                            previousReply: body.textContent,
                        },
                        buildVariant: (newReply) => {
                            setIconLabel(rethinkBtn, "check-spark", "再思考で更新しました", "ui-icon--sm");
                            return {
                                label: `${variants.length + 1}回目（再思考）`,
                                icon: "rethink",
                                text: newReply,
                                badge: "AI再思考で更新済み",
                                badgeIcon: "rethink",
                                tagClass: "msg-tag msg-tag--local",
                                searchQueries: [],
                                searchSources: [],
                                searchFooterText: "AI再思考モード（検索なし・思考レベル Medium）で回答を更新しました",
                                searchFooterIcon: "rethink",
                                searchFooterClass: "msg-search-footer--local",
                            };
                        },
                    })
                );
                actionButtons.push(rethinkBtn);
                rethinkBtnRef = rethinkBtn;
                cacheBar.appendChild(rethinkBtn);
            }

            if (showSearchRefreshBtn) {
                const refreshBtn = document.createElement("button");
                refreshBtn.type = "button";
                refreshBtn.className = "cache-refresh-btn";
                const activeIcon = meta.isFallback || !isSearchOriginated ? "globe-search" : "refresh-search";
                const activeLabel = meta.isFallback
                    ? "ネット検索で再検索する"
                    : isSearchOriginated
                    ? "情報が古い・微妙に違う（再検索する）"
                    : "ネット検索で最新確認・保存";
                refreshBtn.dataset.activeIcon = activeIcon;
                refreshBtn.dataset.activeLabel = activeLabel;
                if (webSearchEnabled) {
                    setIconLabel(refreshBtn, activeIcon, activeLabel, "ui-icon--sm");
                } else {
                    refreshBtn.disabled = true;
                    setIconLabel(refreshBtn, "search-pause", "ネット検索 OFF 中のため無効", "ui-icon--sm");
                }
                refreshBtn.addEventListener("click", () =>
                    runBubbleAction({
                        button: refreshBtn,
                        loadingIcon: "refresh-search",
                        loadingLabel: "最新の情報を調べ直しています…",
                        failIcon: "warn-tri",
                        failLabel: "再検索に失敗・もう一度試す",
                        initialAnimMode: "searching",
                        isRefreshAction: true,
                        extraPayload: { forceRefresh: true },
                        buildVariant: (newReply, newDec) => {
                            const limitReason = String(newDec.searchLimitFallbackReason || "");
                            setIconLabel(
                                refreshBtn,
                                limitReason === "rate_limit" ? "search-pause" : "check-spark",
                                limitReason === "cooldown_24h"
                                    ? "24時間以内・保存検索で応答済み"
                                    : limitReason === "rate_limit"
                                    ? "再検索上限・学習データで応答済み"
                                    : "最新情報に更新しました",
                                "ui-icon--sm"
                            );
                            return {
                                label:
                                    limitReason === "cooldown_24h"
                                        ? `${variants.length + 1}回目（保存検索+AI）`
                                        : limitReason === "rate_limit"
                                        ? `${variants.length + 1}回目（学習知識）`
                                        : `${variants.length + 1}回目（再検索）`,
                                icon:
                                    limitReason === "cooldown_24h"
                                        ? "vault-cache"
                                        : limitReason === "rate_limit"
                                        ? "book"
                                        : newDec.grounded
                                        ? "globe-search"
                                        : "book",
                                text: newReply,
                                badge:
                                    limitReason === "cooldown_24h"
                                        ? "24時間以内の保存検索＋AIで更新"
                                        : limitReason === "rate_limit"
                                        ? "学習知識・保存データで応答"
                                        : newDec.grounded
                                        ? "最新情報に更新済み"
                                        : "通常AIで再取得",
                                badgeIcon:
                                    limitReason === "cooldown_24h"
                                        ? "vault-cache"
                                        : limitReason === "rate_limit"
                                        ? "book"
                                        : newDec.grounded
                                        ? "globe-search"
                                        : "book",
                                tagClass:
                                    limitReason === "rate_limit"
                                        ? "msg-tag msg-tag--local"
                                        : "msg-tag msg-tag--grounded",
                                searchQueries: Array.isArray(newDec.searchQueries) ? newDec.searchQueries : [],
                                searchSources: normalizeSearchSources(newDec.searchSources),
                                searchFooterText:
                                    limitReason === "cooldown_24h"
                                        ? "24時間以内のため再検索せず、保存済み検索情報＋AI学習知識から回答しました"
                                        : limitReason === "rate_limit"
                                        ? "再検索上限のためネット検索をスキップし、学習知識・保存データから回答しました"
                                        : newDec.grounded
                                        ? "ネット検索：再検索で最新情報へ更新しました"
                                        : "ネット検索：再検索を試みましたが上限・混雑のため通常AIで更新",
                                searchFooterIcon:
                                    limitReason === "cooldown_24h"
                                        ? "vault-cache"
                                        : limitReason === "rate_limit"
                                        ? "search-pause"
                                        : newDec.grounded
                                        ? "globe-search"
                                        : "search-pause",
                                searchFooterClass:
                                    limitReason === "rate_limit"
                                        ? "msg-search-footer--local"
                                        : newDec.grounded
                                        ? "msg-search-footer--used"
                                        : "msg-search-footer--attempted",
                            };
                        },
                    })
                );
                actionButtons.push(refreshBtn);
                refreshBtnRef = refreshBtn;
                cacheBar.appendChild(refreshBtn);
            }

            if (cacheBar.children.length > 0) {
                row.appendChild(cacheBar);
                activeCacheBars.push({
                    turnId: meta.turnId,
                    bar: cacheBar,
                    cacheNote,
                    buttons: actionButtons,
                    refreshBtn: refreshBtnRef,
                    rethinkBtn: rethinkBtnRef,
                });
            }
        }

        chatRefs.messages.appendChild(row);
        row.scrollIntoView({ behavior: "smooth", block: "end" });
    }

    function setThinkingPhase(row, mode, isFallback, intent, options = {}) {
        if (!row || !row._bubbleEl) return;

        const normalizedMode =
            mode === "searching"
                ? "searching"
                : mode === "routing"
                ? "routing"
                : mode === "retrying"
                ? "retrying"
                : mode === "cooldown"
                ? "cooldown"
                : mode === "rethink"
                ? "rethink"
                : "local";
        const modeChanged = row._currentMode !== normalizedMode;
        row._currentMode = normalizedMode;
        row._currentFallback = Boolean(isFallback);

        if (row._progressWrapEl) {
            row._progressWrapEl.hidden = normalizedMode !== "cooldown";
        }

        if (normalizedMode === "cooldown") {
            row._bubbleEl.className = "thinking-bubble thinking-bubble--cooldown";
            if (modeChanged) {
                row._stageEl.className = "santa-cooldown-stage";
                row._stageEl.replaceChildren(buildSantaMinuteWaitSvg());
            }
            if (options.lastChanceNow) {
                row._titleEl.textContent = "ラストチャンスの思考を実行しています...";
                row._subTextEl.textContent = "1分間の上限リセットを待ち、北極サーバーへ最終送信中です";
                if (row._progressStatusEl) {
                    row._progressStatusEl.textContent = "回復待機完了 • 最終リクエスト送信中";
                }
                if (row._countdownPillEl) {
                    row._countdownPillEl.textContent = "最終思考中";
                }
                if (row._progressFillEl) {
                    row._progressFillEl.style.width = "100%";
                }
                return;
            }
            const secs = Math.max(1, Math.ceil(Number(options.secondsLeft || 60)));
            const elapsedPct = Math.min(100, Math.max(2, Math.round(((60 - secs) / 60) * 100)));
            if (secs > 45) {
                row._titleEl.textContent = "1分間の利用上限リセットを待っています...";
                row._subTextEl.textContent = "北極の夜空をソリで静かに旋回中（完了後にラストチャンスの思考を開始）";
            } else if (secs > 30) {
                row._titleEl.textContent = "暖炉の小屋でトナカイたちが休息しながら回復待ち...";
                row._subTextEl.textContent = "1分間の上限リセットに合わせてもう一度考え直す準備をしています";
            } else if (secs > 15) {
                row._titleEl.textContent = "プレゼント袋と手紙を整理して待機中です...";
                row._subTextEl.textContent = "半分を過ぎました。待機後に自動でラストチャンスの思考を実行します";
            } else {
                row._titleEl.textContent = "まもなくラストチャンスの思考が始まります...";
                row._subTextEl.textContent = "雪夜の準備が整いました。あと少しで自動的に最終思考を行います";
            }
            if (row._progressStatusEl) {
                row._progressStatusEl.textContent = "1分間リセット待機（自動ラストチャンス実行）";
            }
            if (row._countdownPillEl) {
                row._countdownPillEl.textContent = `あと ${secs} 秒`;
            }
            if (row._progressFillEl) {
                row._progressFillEl.style.width = `${elapsedPct}%`;
            }
            return;
        }

        if (normalizedMode === "rethink") {
            row._bubbleEl.className = "thinking-bubble thinking-bubble--rethink";
            if (modeChanged) {
                row._stageEl.className = "santa-rethink-stage";
                row._stageEl.replaceChildren(buildSantaRethinkSvg());
            }
            row._titleEl.textContent = "サンタさんがツリーの灯りのもとでじっくり考え直しています...";
            row._subTextEl.textContent = "再度思考モード（Medium・検索なし）でより分かりやすく練り直し中";
            return;
        }

        if (normalizedMode === "retrying") {
            row._bubbleEl.className = "thinking-bubble thinking-bubble--retrying";
            if (modeChanged) {
                row._stageEl.className = "santa-relay-stage";
                row._stageEl.replaceChildren(buildPolarRelaySvg());
            }
            if (options.retryingNow) {
                row._titleEl.textContent = "1回だけ自動で再試行しています...";
                row._subTextEl.textContent = "5秒待機後のリクエストをAIサーバーへ再送信中です";
                return;
            }
            const secs = Math.max(1, Math.ceil(Number(options.secondsLeft || 5)));
            if (options.isOffline) {
                row._titleEl.textContent = "現在オフライン状態です";
                row._subTextEl.textContent = `接続復帰をお待ちください（あと ${secs} 秒後に1回だけ自動で再試行します）`;
            } else {
                row._titleEl.textContent = "AIサーバー側が一時的に応答できないか混雑しています";
                row._subTextEl.textContent = `APIエラー発生のため、あと ${secs} 秒待機して1回だけ自動で再試行します`;
            }
            return;
        }

        if (normalizedMode === "routing") {
            row._bubbleEl.className = "thinking-bubble thinking-bubble--routing";
            if (modeChanged) {
                row._stageEl.className = "santa-compass-stage";
                row._stageEl.replaceChildren(buildPolarCompassSvg());
            }
            row._titleEl.textContent = "質問内容から検索が必要か自動識別中です...";
            row._subTextEl.textContent = options.slowNotice
                ? "判定に少し時間がかかっています（AIサーバー応答待ち）"
                : "検索枠を節約するため内容を解析しています";
            return;
        }

        if (normalizedMode === "searching") {
            row._bubbleEl.className = "thinking-bubble thinking-bubble--searching";
            if (modeChanged) {
                row._stageEl.className = "santa-search-stage";
                row._stageEl.replaceChildren(buildSantaSearchSvg());
            }
            row._titleEl.textContent = options.isRefreshAction
                ? "サンタさんがクリスマスレーダーで最新情報を再探索中です..."
                : "サンタさんがネットの最新情報を探索中です...";
            row._subTextEl.textContent = options.slowNotice
                ? "検索と整理に少し時間がかかっています（このままお待ちください）"
                : options.isRefreshAction
                ? "星明かりの北極地球儀で最新情報をスキャン中"
                : "世界の相場・最新ニュースをライブ検索中";
            return;
        }

        row._bubbleEl.className = "thinking-bubble thinking-bubble--local";
        if (modeChanged) {
            row._stageEl.className = "santa-book-stage";
            row._stageEl.replaceChildren(buildSantaBookSvg());
        }

        if (isFallback) {
            row._titleEl.textContent = "検索回線が混雑中のため、検索なしモードで考え中です...";
            row._subTextEl.textContent = "北極の知恵と記憶をたどってお返事を作成中";
        } else if (options.slowNotice) {
            row._titleEl.textContent = "北極からのお返事を作成しています...";
            row._subTextEl.textContent = "AIサーバーで応答を作成しています（混雑中のため少し時間がかかっています）";
        } else if (intent === "greeting") {
            row._titleEl.textContent = "サンタさんが笑顔でお返事を準備中です...";
            row._subTextEl.textContent = "北極の書斎から温かいご挨拶をお届けします";
        } else if (intent === "santa_thoughts") {
            row._titleEl.textContent = "サンタさんがあなたの想いを受け止めています...";
            row._subTextEl.textContent = "検索は使わず、あなたの気持ちに寄り添って考え中";
        } else {
            row._titleEl.textContent = "サンタさんが北極の書庫で考え中です...";
            row._subTextEl.textContent = "検索を使わずにクリスマスの伝承から調査中";
        }
    }

    function createThinkingElement(initialMode = "local", intent = "general", options = {}) {
        const row = document.createElement("div");
        row.className = "msg-row msg-row--bot";
        row.setAttribute("role", "status");
        row.setAttribute("aria-live", "polite");

        const bubble = document.createElement("div");
        bubble.className = "thinking-bubble";

        const stage = document.createElement("div");

        const copy = document.createElement("div");
        copy.className = "thinking-copy";

        const title = document.createElement("div");
        title.className = "thinking-copy__title";

        const sub = document.createElement("div");
        sub.className = "thinking-copy__sub";

        const subText = document.createElement("span");

        const dots = document.createElement("span");
        dots.className = "aurora-dots";
        dots.setAttribute("aria-hidden", "true");
        dots.appendChild(document.createElement("span"));
        dots.appendChild(document.createElement("span"));
        dots.appendChild(document.createElement("span"));
        dots.appendChild(document.createElement("span"));

        sub.appendChild(subText);
        sub.appendChild(dots);

        const progressWrap = document.createElement("div");
        progressWrap.className = "cooldown-progress-wrap";
        progressWrap.hidden = true;

        const progressMeta = document.createElement("div");
        progressMeta.className = "cooldown-progress-meta";

        const progressStatus = document.createElement("span");
        const countdownPill = document.createElement("span");
        countdownPill.className = "cooldown-countdown-pill";
        progressMeta.appendChild(progressStatus);
        progressMeta.appendChild(countdownPill);

        const progressTrack = document.createElement("div");
        progressTrack.className = "cooldown-progress-track";
        const progressFill = document.createElement("div");
        progressFill.className = "cooldown-progress-fill";
        progressTrack.appendChild(progressFill);

        progressWrap.appendChild(progressMeta);
        progressWrap.appendChild(progressTrack);

        copy.appendChild(title);
        copy.appendChild(sub);
        copy.appendChild(progressWrap);

        bubble.appendChild(stage);
        bubble.appendChild(copy);
        row.appendChild(bubble);

        row._bubbleEl = bubble;
        row._stageEl = stage;
        row._titleEl = title;
        row._subTextEl = subText;
        row._progressWrapEl = progressWrap;
        row._progressStatusEl = progressStatus;
        row._countdownPillEl = countdownPill;
        row._progressFillEl = progressFill;
        row._currentMode = "";

        setThinkingPhase(row, initialMode, false, intent, options);

        return row;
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

    function setTurnEditingHighlight(turnId, active) {
        if (typeof turnId !== "number") return;
        const rows = turnDomRows.get(turnId) || [];
        for (const r of rows) {
            r.classList.toggle("msg-row--editing", Boolean(active));
        }
    }

    function clearPendingEditState({ restoreDraft = false } = {}) {
        if (!pendingEditState) {
            if (chatRefs?.editBanner) {
                chatRefs.editBanner.hidden = true;
            }
            return;
        }
        const prev = pendingEditState;
        setTurnEditingHighlight(prev.turnId, false);
        pendingEditState = null;
        if (chatRefs?.editBanner) {
            chatRefs.editBanner.hidden = true;
        }
        if (restoreDraft && chatRefs?.input) {
            chatRefs.input.value = String(prev.prevDraft || "").slice(0, MAX_INPUT_LENGTH);
            autoResizeTextarea();
            updateCounterAndButton();
            chatRefs.input.focus();
        }
    }

    function cancelEditMode() {
        if (isSending || !pendingEditState) return;
        clearPendingEditState({ restoreDraft: true });
    }

    function deleteConversationTurn(turnId) {
        if (isSending || isWorkspaceReadOnlyLocked() || typeof turnId !== "number") return;
        if (pendingEditState && pendingEditState.turnId === turnId) {
            clearPendingEditState({ restoreDraft: false });
        }
        const rowsToRemove = turnDomRows.get(turnId) || [];
        for (const r of rowsToRemove) {
            r.remove();
        }
        turnDomRows.delete(turnId);
        chatHistory = chatHistory.filter((entry) => entry._turnId !== turnId);
        santaThoughtNotes = santaThoughtNotes.filter((item) => item.turnId !== turnId);
        editTurnButtons = editTurnButtons.filter((entry) => entry.turnId !== turnId);
        deleteTurnButtons = deleteTurnButtons.filter((entry) => entry.turnId !== turnId);
        activeCacheBars = activeCacheBars.filter((entry) => {
            if (entry.turnId !== turnId) return true;
            for (const btn of entry.buttons || []) {
                btn.disabled = true;
                btn.remove();
            }
            if (entry.bar) {
                entry.bar.remove();
            }
            return false;
        });
        updateCounterAndButton();
        if (chatHistory.length > 0) {
            scheduleSaveCurrentConversation();
        } else if (currentConversationId && isApprovedAccountActive()) {
            const deletedId = currentConversationId;
            currentConversationId = null;
            void deleteSavedConversationById(deletedId);
        }
    }

    function editAndRetryTurn(turnId, originalText) {
        if (isSending || isWorkspaceReadOnlyLocked() || typeof turnId !== "number" || !chatRefs) return;
        const prevDraft = pendingEditState ? pendingEditState.prevDraft : chatRefs.input.value;
        if (pendingEditState) {
            setTurnEditingHighlight(pendingEditState.turnId, false);
        }
        const targetText = String(originalText || "");
        pendingEditState = {
            turnId,
            originalText: targetText,
            prevDraft,
        };
        setTurnEditingHighlight(turnId, true);
        chatRefs.input.value = targetText.slice(0, MAX_INPUT_LENGTH);
        autoResizeTextarea();
        if (chatRefs.editBanner && chatRefs.editBannerText) {
            const snippet = targetText.trim().replace(/\s+/g, " ").slice(0, 22);
            const suffix = targetText.trim().length > 22 ? "…" : "";
            chatRefs.editBannerText.textContent = `編集中：「${snippet}${suffix}」（送信で差し替え）`;
            chatRefs.editBanner.hidden = false;
        }
        updateCounterAndButton();
        chatRefs.input.focus();
    }

    function syncDeleteTurnButtons() {
        const disabled = isSending || isWorkspaceReadOnlyLocked();
        for (const entry of editTurnButtons) {
            if (entry.btn) {
                entry.btn.disabled = disabled;
            }
        }
        for (const entry of deleteTurnButtons) {
            if (entry.btn) {
                entry.btn.disabled = disabled;
            }
        }
    }

    function retirePreviousActionBars() {
        for (const entry of activeCacheBars) {
            for (const btn of entry.buttons || []) {
                btn.disabled = true;
                btn.remove();
            }
            if (entry.bar && entry.bar.children.length === 0) {
                entry.bar.remove();
            }
        }
        activeCacheBars = [];
    }

    function syncActiveRefreshButtons() {
        const locked = isWorkspaceReadOnlyLocked();
        for (const entry of activeCacheBars) {
            if (entry.rethinkBtn && entry.rethinkBtn.parentNode && entry.rethinkBtn.dataset.completed !== "true") {
                entry.rethinkBtn.disabled = isSending || locked;
            }
            const btn = entry.refreshBtn;
            if (!btn || !btn.parentNode || btn.dataset.completed === "true") {
                continue;
            }
            if (locked) {
                btn.disabled = true;
            } else if (webSearchEnabled) {
                btn.disabled = isSending;
                setIconLabel(
                    btn,
                    btn.dataset.activeIcon || "refresh-search",
                    btn.dataset.activeLabel || "情報が古い・微妙に違う（再検索する）",
                    "ui-icon--sm"
                );
            } else {
                btn.disabled = true;
                setIconLabel(btn, "search-pause", "ネット検索 OFF 中のため無効", "ui-icon--sm");
            }
        }
    }

    function updateSearchToggleUi() {
        if (!chatRefs?.searchToggleButton) return;
        const btn = chatRefs.searchToggleButton;
        btn.classList.toggle("search-toggle-btn--on", webSearchEnabled);
        btn.setAttribute("aria-checked", String(webSearchEnabled));
        btn.setAttribute(
            "aria-label",
            webSearchEnabled ? "ネット検索 ON（クリックでOFF）" : "ネット検索 OFF（クリックでON）"
        );
        btn.title = webSearchEnabled
            ? "質問に応じて自動でネット検索（検索不要の指示がある時は自動スキップ）"
            : "ネット検索をOFFにして通常AIのみで回答（検索APIを消費しません）";
        if (chatRefs.searchToggleIconSlot) {
            chatRefs.searchToggleIconSlot.replaceChildren(
                buildUiIconSvg(webSearchEnabled ? "globe-search" : "search-pause", "ui-icon--sm")
            );
        }
        if (chatRefs.searchToggleLabel) {
            chatRefs.searchToggleLabel.textContent = webSearchEnabled
                ? "ネット検索: ON"
                : "ネット検索: OFF";
        }
        syncActiveRefreshButtons();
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

        const locked = isWorkspaceReadOnlyLocked();
        const trimmed = chatRefs.input.value.trim();
        chatRefs.input.disabled = isSending || locked;
        chatRefs.input.placeholder = locked
            ? "現在利用制限・凍結中のため送信できません（過去の会話のみ閲覧できます）"
            : "サンタさんへの想いや質問をどうぞ";
        chatRefs.sendButton.disabled = locked || isSending || trimmed.length === 0 || len > MAX_INPUT_LENGTH;
        if (chatRefs.searchToggleButton) {
            chatRefs.searchToggleButton.disabled = locked || isSending;
        }
        if (chatRefs.resetButton) {
            chatRefs.resetButton.disabled = locked || isSending || chatHistory.length === 0;
        }
        if (chatRefs.editCancelButton) {
            chatRefs.editCancelButton.disabled = locked || isSending;
        }
        if (chatRefs.historyCounter) {
            const activeTurns = Math.floor(buildRecentHistoryForApi(chatHistory).length / 2);
            const maxTurns = Math.floor(MAX_HISTORY_MESSAGES / 2);
            chatRefs.historyCounter.textContent = `履歴 ${activeTurns}/${maxTurns}`;
        }
        syncDeleteTurnButtons();
        syncActiveRefreshButtons();
    }

    function buildRecentHistoryForApi(sourceHistory) {
        const sliced = Array.isArray(sourceHistory) ? sourceHistory.slice(-MAX_HISTORY_MESSAGES) : [];
        const normalized = [];
        for (const item of sliced) {
            const role = item?.role === "model" ? "model" : item?.role === "user" ? "user" : null;
            const text = typeof item?.parts?.[0]?.text === "string" ? item.parts[0].text.trim() : "";
            if (!role || !text) continue;
            normalized.push({ role, parts: [{ text }] });
        }
        while (normalized.length > 1 && normalized[0].role !== "user") {
            normalized.shift();
        }
        const alternating = [];
        for (const msg of normalized) {
            const prev = alternating[alternating.length - 1];
            if (prev && prev.role === msg.role) {
                prev.parts[0].text = `${prev.parts[0].text}\n${msg.parts[0].text}`;
            } else {
                alternating.push(msg);
            }
        }
        return alternating;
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
        santaThoughtNotes = [];
        webSearchEnabled = true;
        activeCacheBars = [];
        turnDomRows = new Map();
        editTurnButtons = [];
        deleteTurnButtons = [];
        pendingEditState = null;
        nextTurnId = 1;

        const workspace = document.createElement("div");
        workspace.className = "chat-workspace";

        // ヘッダー
        const header = document.createElement("header");
        header.className = "chat-header";

        const brand = document.createElement("div");
        brand.className = "chat-header__brand";

        const emblem = document.createElement("div");
        emblem.className = "chat-header__emblem";
        emblem.appendChild(buildSantaPortraitSvg());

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

        const headerActions = document.createElement("div");
        headerActions.className = "chat-header__actions";

        const accountBtn = document.createElement("button");
        accountBtn.type = "button";
        accountBtn.id = "account-menu-button";
        accountBtn.className = "account-menu-button";
        accountBtn.setAttribute("aria-label", "北極アカウント（Googleログイン・履歴保存）");
        accountBtn.setAttribute("title", "Googleログインで会話履歴の保存・管理を行います（未ログインでもそのまま使えます）");
        setIconLabel(accountBtn, "santa-account", "保存ログイン", "ui-icon--sm");

        const resetBtn = document.createElement("button");
        resetBtn.type = "button";
        resetBtn.className = "reset-chat-button";
        resetBtn.disabled = true;
        resetBtn.setAttribute("aria-label", "会話をリセットして最初から始める");
        resetBtn.setAttribute("title", "表示中のメッセージとAIへの会話履歴をリセットし、最初からやり直します");
        setIconLabel(resetBtn, "reset-refresh", "会話をリセット", "ui-icon--sm");

        const lockBtn = document.createElement("button");
        lockBtn.type = "button";
        lockBtn.className = "lock-button";
        lockBtn.appendChild(buildLockIconSvg());
        const lockLabel = document.createElement("span");
        lockLabel.textContent = "ロック";
        lockBtn.appendChild(lockLabel);
        lockBtn.addEventListener("click", () => lockWorkspace("セッションをロックし、会話履歴を消去しました。"));

        headerActions.appendChild(accountBtn);
        headerActions.appendChild(resetBtn);
        headerActions.appendChild(lockBtn);

        header.appendChild(brand);
        header.appendChild(headerActions);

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
        setIconLabel(wTag, "tree-star", "North Pole Live", "ui-icon--sm");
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
                    if (isSending || isWorkspaceReadOnlyLocked() || !chatRefs) return;
                    clearPendingEditState({ restoreDraft: false });
                    chatRefs.input.value = q.slice(0, MAX_INPUT_LENGTH);
                    autoResizeTextarea();
                    updateCounterAndButton();
                    sendMessage();
                });
                chips.appendChild(chip);
            }
            welcomeBubble.appendChild(chips);
        }

        const privacyNote = document.createElement("p");
        privacyNote.className = "welcome-privacy-note";
        privacyNote.textContent = "※スパム・不正防止のため、直近の送信と暗号化端末識別子が管理者により確認・制限される場合があります。";
        welcomeBubble.appendChild(privacyNote);

        welcomeRow.appendChild(welcomeBubble);
        messages.appendChild(welcomeRow);

        const banBanner = document.createElement("div");
        banBanner.id = "polar-ban-banner";
        banBanner.className = "polar-ban-banner";
        banBanner.hidden = true;
        const banBannerInfo = document.createElement("div");
        banBannerInfo.className = "polar-ban-banner__info";
        banBannerInfo.appendChild(buildUiIconSvg("snow-lock", "ui-icon--sm"));
        const banBannerLabel = document.createElement("span");
        banBannerLabel.textContent = "制限中（過去の会話のみ閲覧可能）";
        banBannerInfo.appendChild(banBannerLabel);
        const banBannerBtn = document.createElement("button");
        banBannerBtn.type = "button";
        banBannerBtn.className = "polar-ban-banner__btn";
        banBannerBtn.textContent = "詳細・復活申請";
        banBannerBtn.addEventListener("click", () => {
            if (activeBanInfo?.blocked && chatRefs?.banOverlay) {
                renderBanOverlayCard();
                chatRefs.banOverlay.hidden = false;
            }
        });
        banBanner.appendChild(banBannerInfo);
        banBanner.appendChild(banBannerBtn);

        // コンポーザー
        const composer = document.createElement("div");
        composer.className = "chat-composer";

        const editBanner = document.createElement("div");
        editBanner.id = "composer-edit-banner";
        editBanner.className = "composer-edit-banner";
        editBanner.hidden = true;

        const editBannerLabel = document.createElement("div");
        editBannerLabel.className = "composer-edit-banner__info";
        editBannerLabel.appendChild(buildUiIconSvg("edit-pencil", "ui-icon--sm"));
        const editBannerText = document.createElement("span");
        editBannerText.className = "composer-edit-banner__text";
        editBannerText.textContent = "メッセージを編集中（送信で差し替え）";
        editBannerLabel.appendChild(editBannerText);

        const editCancelBtn = document.createElement("button");
        editCancelBtn.type = "button";
        editCancelBtn.id = "cancel-edit-button";
        editCancelBtn.className = "composer-edit-cancel-btn";
        editCancelBtn.setAttribute("aria-label", "編集をキャンセルして元の会話を残す");
        setIconLabel(editCancelBtn, "cancel-x", "キャンセル", "ui-icon--sm");
        editCancelBtn.addEventListener("click", cancelEditMode);

        editBanner.appendChild(editBannerLabel);
        editBanner.appendChild(editCancelBtn);

        const composerBox = document.createElement("div");
        composerBox.className = "composer-box";

        const textarea = document.createElement("textarea");
        textarea.id = "user-input";
        textarea.className = "composer-input";
        textarea.rows = 1;
        textarea.maxLength = MAX_INPUT_LENGTH;
        textarea.placeholder = "サンタさんへの想いや質問をどうぞ";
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

        const metaLeft = document.createElement("div");
        metaLeft.className = "composer-meta__left";

        const searchToggleBtn = document.createElement("button");
        searchToggleBtn.type = "button";
        searchToggleBtn.id = "search-toggle-btn";
        searchToggleBtn.className = "search-toggle-btn search-toggle-btn--on";
        searchToggleBtn.setAttribute("role", "switch");
        searchToggleBtn.setAttribute("aria-checked", "true");

        const searchToggleDot = document.createElement("span");
        searchToggleDot.className = "search-toggle-btn__dot";
        searchToggleDot.setAttribute("aria-hidden", "true");

        const searchToggleIconSlot = document.createElement("span");
        searchToggleIconSlot.className = "search-toggle-btn__icon";
        searchToggleIconSlot.setAttribute("aria-hidden", "true");

        const searchToggleLabel = document.createElement("span");
        searchToggleLabel.className = "search-toggle-btn__label";
        searchToggleLabel.textContent = "ネット検索: ON";

        searchToggleBtn.appendChild(searchToggleDot);
        searchToggleBtn.appendChild(searchToggleIconSlot);
        searchToggleBtn.appendChild(searchToggleLabel);

        const hint = document.createElement("span");
        hint.id = "composer-storage-hint";
        hint.className = "composer-meta__hint";
        hint.textContent = "ゲスト利用中（リロードで完全消去）";

        metaLeft.appendChild(searchToggleBtn);
        metaLeft.appendChild(hint);

        const metaRight = document.createElement("div");
        metaRight.className = "composer-meta__right";

        const historyCounter = document.createElement("span");
        historyCounter.id = "history-count-mini";
        historyCounter.className = "history-count-mini";
        historyCounter.title = `AIに送信される会話履歴の上限は直近${Math.floor(MAX_HISTORY_MESSAGES / 2)}往復です`;
        historyCounter.textContent = `履歴 0/${Math.floor(MAX_HISTORY_MESSAGES / 2)}`;

        const counter = document.createElement("span");
        counter.id = "char-counter";
        counter.className = "char-counter";
        counter.textContent = `残り ${MAX_INPUT_LENGTH} 文字`;

        metaRight.appendChild(historyCounter);
        metaRight.appendChild(counter);

        metaRow.appendChild(metaLeft);
        metaRow.appendChild(metaRight);

        composer.appendChild(editBanner);
        composer.appendChild(composerBox);
        composer.appendChild(metaRow);

        const accountModal = document.createElement("div");
        accountModal.id = "polar-account-modal";
        accountModal.className = "polar-account-modal";
        accountModal.hidden = true;
        accountModal.setAttribute("role", "dialog");
        accountModal.setAttribute("aria-modal", "true");
        accountModal.setAttribute("aria-label", "北極アカウント・会話履歴管理");

        const accountModalCard = document.createElement("div");
        accountModalCard.className = "polar-account-card";
        accountModal.appendChild(accountModalCard);

        accountModal.addEventListener("click", (evt) => {
            if (evt.target === accountModal) {
                accountModal.hidden = true;
            }
        });

        const banOverlay = document.createElement("div");
        banOverlay.id = "polar-ban-overlay";
        banOverlay.className = "polar-ban-overlay";
        banOverlay.hidden = true;
        banOverlay.setAttribute("role", "dialog");
        banOverlay.setAttribute("aria-modal", "true");
        banOverlay.setAttribute("aria-label", "利用制限・凍結のお知らせ");

        const banFx = document.createElement("div");
        banFx.className = "polar-ban-stage-fx";
        const sweep = document.createElement("div");
        sweep.className = "polar-ban-sweep";
        const frostSvg = createSvgElement("svg", {
            viewBox: "0 0 800 500",
            fill: "none",
            class: "polar-ban-frost-svg",
            "aria-hidden": "true",
        });
        frostSvg.appendChild(createSvgElement("path", { d: "M0 0L210 140L320 95M800 0L590 155L475 110", stroke: "#bae6fd", "stroke-width": "1.6", class: "polar-ban-frost-line" }));
        frostSvg.appendChild(createSvgElement("path", { d: "M0 500L235 355L345 395M800 500L565 345L450 385", stroke: "#bae6fd", "stroke-width": "1.6", class: "polar-ban-frost-line polar-ban-frost-line--delay" }));
        banFx.appendChild(sweep);
        banFx.appendChild(frostSvg);

        const banOverlayCard = document.createElement("div");
        banOverlayCard.className = "polar-ban-card";
        banOverlay.appendChild(banFx);
        banOverlay.appendChild(banOverlayCard);

        workspace.appendChild(header);
        workspace.appendChild(banBanner);
        workspace.appendChild(messages);
        workspace.appendChild(composer);
        workspace.appendChild(accountModal);
        workspace.appendChild(banOverlay);

        chatMount.appendChild(workspace);

        googleClientIdConfig = String(workspaceConfig?.googleClientId || "").trim();
        currentConversationId = null;
        currentConversationOwnerSub = null;
        activeBanInfo = null;

        chatRefs = {
            messages,
            welcomeRow,
            input: textarea,
            sendButton: sendBtn,
            counter,
            historyCounter,
            storageHint: hint,
            resetButton: resetBtn,
            accountButton: accountBtn,
            accountModal,
            accountModalCard,
            banBanner,
            banBannerLabel,
            banOverlay,
            banOverlayCard,
            editBanner,
            editBannerText,
            editCancelButton: editCancelBtn,
            searchToggleButton: searchToggleBtn,
            searchToggleIconSlot,
            searchToggleLabel,
        };

        accountBtn.addEventListener("click", () => {
            openAccountModal();
        });

        resetBtn.addEventListener("click", () => {
            if (isSending || isWorkspaceReadOnlyLocked() || !chatRefs) return;
            clearActiveChatWorkspaceView({ preserveOwner: true });
            chatRefs.input.focus();
        });

        ensureGoogleSignInScript();
        updateAccountUiBadges();

        updateSearchToggleUi();

        searchToggleBtn.addEventListener("click", () => {
            if (isSending || isWorkspaceReadOnlyLocked()) return;
            webSearchEnabled = !webSearchEnabled;
            updateSearchToggleUi();
        });

        textarea.addEventListener("input", () => {
            autoResizeTextarea();
            updateCounterAndButton();
        });

        textarea.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && pendingEditState && !event.isComposing) {
                event.preventDefault();
                cancelEditMode();
                return;
            }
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
        if (workspaceConfig?.banInfo?.blocked) {
            applyBanLockoutState(workspaceConfig.banInfo, { showOverlay: true });
        } else {
            textarea.focus();
        }
    }

    function clearActiveChatWorkspaceView({ preserveOwner = false } = {}) {
        clearPendingEditState({ restoreDraft: false });
        chatHistory = [];
        santaThoughtNotes = [];
        activeCacheBars = [];
        turnDomRows = new Map();
        editTurnButtons = [];
        deleteTurnButtons = [];
        nextTurnId = 1;
        currentConversationId = null;
        if (!preserveOwner) {
            currentConversationOwnerSub = isApprovedAccountActive() ? accountState.user.sub : null;
        }
        if (chatRefs?.messages && chatRefs?.welcomeRow) {
            chatRefs.messages.replaceChildren(chatRefs.welcomeRow);
        }
        updateCounterAndButton();
    }

    function formatBanRemainingClock(ms) {
        const totalSec = Math.max(0, Math.ceil(ms / 1000));
        const hrs = Math.floor(totalSec / 3600);
        const mins = Math.floor((totalSec % 3600) / 60);
        const secs = totalSec % 60;
        if (hrs > 0) {
            return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
        }
        return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }

    function renderBanOverlayCard() {
        if (!chatRefs?.banOverlay || !chatRefs?.banOverlayCard || !activeBanInfo?.blocked) return;
        const info = activeBanInfo;
        const overlay = chatRefs.banOverlay;
        const card = chatRefs.banOverlayCard;
        overlay.dataset.banKind = info.banType || "freeze";
        card.replaceChildren();

        const crestWrap = document.createElement("div");
        crestWrap.className = "polar-ban-crest-wrap";
        const crestRing = document.createElement("div");
        crestRing.className = "polar-ban-crest-ring";
        crestWrap.appendChild(crestRing);
        crestWrap.appendChild(buildCinematicBanCrestSvg(info.banType));
        card.appendChild(crestWrap);

        const stamp = document.createElement("div");
        stamp.className = "polar-ban-stamp";
        stamp.textContent = info.stageLabel || "利用制限・凍結中";
        card.appendChild(stamp);

        const title = document.createElement("h2");
        title.className = "polar-ban-title";
        title.textContent =
            info.banType === "perm_ban"
                ? "悪い子リスト封印（永久BAN）"
                : info.banType === "freeze"
                ? "アカウント・端末を凍結しました"
                : "連続送信制限を発動しました";
        card.appendChild(title);

        const reasonP = document.createElement("p");
        reasonP.className = "polar-ban-reason";
        reasonP.textContent =
            info.banReason ||
            "ルール違反または短時間での連打が検知されたため、新しい送信・検索を停止しました。";
        card.appendChild(reasonP);

        if (info.banType === "temp_ban" && info.banUntil) {
            const timerBox = document.createElement("div");
            timerBox.className = "polar-ban-timer-box";
            const timerLbl = document.createElement("span");
            timerLbl.className = "polar-ban-timer-label";
            timerLbl.textContent = "自動解除までの残り時間";
            const timerVal = document.createElement("span");
            timerVal.className = "polar-ban-timer-value";
            const rem = Math.max(0, Date.parse(info.banUntil) - Date.now());
            timerVal.textContent = rem > 0 ? formatBanRemainingClock(rem) : "00:00（解除確認できます）";
            timerBox.appendChild(timerLbl);
            timerBox.appendChild(timerVal);
            card.appendChild(timerBox);
            chatRefs.banTimerValueEl = timerVal;
        } else {
            chatRefs.banTimerValueEl = null;
        }

        const actionRow = document.createElement("div");
        actionRow.className = "polar-ban-actions";

        const readOnlyBtn = document.createElement("button");
        readOnlyBtn.type = "button";
        readOnlyBtn.className = "polar-account-ghost-btn";
        readOnlyBtn.textContent = "過去の会話を見る（閲覧専用）";
        readOnlyBtn.addEventListener("click", () => {
            if (chatRefs?.banOverlay) chatRefs.banOverlay.hidden = true;
        });
        actionRow.appendChild(readOnlyBtn);

        if (info.banType === "temp_ban") {
            const recheckBtn = document.createElement("button");
            recheckBtn.type = "button";
            recheckBtn.className = "polar-primary-btn";
            recheckBtn.textContent = "制限解除を再確認";
            recheckBtn.addEventListener("click", async () => {
                recheckBtn.disabled = true;
                try {
                    const res = await callAccountApi("check_ban_status");
                    if (res?.ok && res.banInfo) {
                        applyBanLockoutState(res.banInfo, { showOverlay: Boolean(res.banInfo.blocked) });
                    }
                } finally {
                    recheckBtn.disabled = false;
                }
            });
            actionRow.appendChild(recheckBtn);
        }

        card.appendChild(actionRow);

        // 復活申請フォーム
        const appealBox = document.createElement("div");
        appealBox.className = "polar-ban-appeal-box";
        const appealTitle = document.createElement("p");
        appealTitle.className = "polar-ban-appeal-title";
        appealTitle.textContent = "運営への復活申請";
        appealBox.appendChild(appealTitle);

        if (info.appealPending || !info.canAppeal) {
            const sentMsg = document.createElement("p");
            sentMsg.className = "polar-account-muted";
            sentMsg.textContent = "復活申請は送信済みです。専用管理サイトでの確認結果をお待ちください。";
            appealBox.appendChild(sentMsg);

            const refreshAppealBtn = document.createElement("button");
            refreshAppealBtn.type = "button";
            refreshAppealBtn.className = "polar-mode-switch-btn";
            refreshAppealBtn.textContent = "最新の承認状態を確認";
            refreshAppealBtn.addEventListener("click", async () => {
                refreshAppealBtn.disabled = true;
                try {
                    const res = await callAccountApi("check_ban_status");
                    if (res?.ok && res.banInfo) {
                        applyBanLockoutState(res.banInfo, { showOverlay: Boolean(res.banInfo.blocked) });
                    }
                } finally {
                    refreshAppealBtn.disabled = false;
                }
            });
            appealBox.appendChild(refreshAppealBtn);
        } else {
            const appealForm = document.createElement("form");
            appealForm.className = "polar-request-form";
            const appealInput = document.createElement("textarea");
            appealInput.rows = 2;
            appealInput.maxLength = 400;
            appealInput.className = "polar-form-textarea";
            appealInput.placeholder = "誤検知や反省内容など、管理者への復活申請メッセージ（4文字以上）";
            const appealErr = document.createElement("p");
            appealErr.className = "polar-account-alert polar-account-alert--error";
            appealErr.hidden = true;
            const appealSubmit = document.createElement("button");
            appealSubmit.type = "submit";
            appealSubmit.className = "polar-primary-btn";
            appealSubmit.textContent = "運営に復活申請を送る";

            appealForm.addEventListener("submit", async (evt) => {
                evt.preventDefault();
                const val = appealInput.value.trim();
                if (val.length < 4) {
                    appealErr.textContent = "申請理由は4文字以上で入力してください。";
                    appealErr.hidden = false;
                    return;
                }
                appealSubmit.disabled = true;
                appealErr.hidden = true;
                try {
                    const res = await callAccountApi("submit_appeal", { reason: val });
                    if (!res?.ok) {
                        appealErr.textContent = res?.error || "復活申請の送信に失敗しました。";
                        appealErr.hidden = false;
                        appealSubmit.disabled = false;
                        return;
                    }
                    if (res.banInfo) {
                        applyBanLockoutState(res.banInfo, { showOverlay: true });
                    }
                } catch {
                    appealErr.textContent = "通信中にエラーが発生しました。";
                    appealErr.hidden = false;
                    appealSubmit.disabled = false;
                }
            });

            appealForm.appendChild(appealInput);
            appealForm.appendChild(appealErr);
            appealForm.appendChild(appealSubmit);
            appealBox.appendChild(appealForm);
        }
        card.appendChild(appealBox);
    }

    function replayBanStageAnimation(overlay, kind) {
        if (!overlay) return;
        overlay.hidden = true;
        overlay.dataset.banKind = kind || "freeze";
        void overlay.offsetWidth;
        overlay.hidden = false;
    }

    function showSafetyWarningOverlay(warningInfo, replyText = "") {
        if (!chatRefs?.banOverlay || !chatRefs?.banOverlayCard) return;
        const overlay = chatRefs.banOverlay;
        const card = chatRefs.banOverlayCard;
        const wCount = Math.max(1, Number(warningInfo?.warningCount || 1));
        const maxW = Math.max(wCount, Number(warningInfo?.maxWarnings || 3));
        const remaining = Math.max(0, maxW - wCount);

        card.replaceChildren();

        const crestWrap = document.createElement("div");
        crestWrap.className = "polar-ban-crest-wrap";
        const crestRing = document.createElement("div");
        crestRing.className = "polar-ban-crest-ring";
        crestWrap.appendChild(crestRing);
        crestWrap.appendChild(buildCinematicBanCrestSvg("warning"));
        card.appendChild(crestWrap);

        const stamp = document.createElement("div");
        stamp.className = "polar-ban-stamp";
        stamp.textContent = `BAN 警告 ・ ${wCount} / ${maxW} 回目`;
        card.appendChild(stamp);

        const title = document.createElement("h2");
        title.className = "polar-ban-title";
        title.textContent =
            remaining > 0
                ? `不適切な発言を検知しました（あと${remaining}回で凍結）`
                : "不適切な発言に対する最終警告";
        card.appendChild(title);

        const reasonP = document.createElement("p");
        reasonP.className = "polar-ban-reason";
        reasonP.textContent =
            replyText ||
            `安全ガイドライン違反（${warningInfo?.reason || "不適切な表現"}）により送信をブロックしました。`;
        card.appendChild(reasonP);

        const meter = document.createElement("div");
        meter.className = "polar-warn-meter";
        for (let step = 1; step <= maxW; step += 1) {
            const cell = document.createElement("div");
            const isHit = step <= wCount;
            cell.className = `polar-warn-step${isHit ? " polar-warn-step--hit" : ""}`;
            cell.textContent = step < maxW ? `警告 ${step}` : "3回で凍結";
            meter.appendChild(cell);
        }
        card.appendChild(meter);

        const actionRow = document.createElement("div");
        actionRow.className = "polar-ban-actions";
        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "polar-primary-btn";
        dismissBtn.textContent = "反省してチャットに戻る";
        dismissBtn.addEventListener("click", () => {
            overlay.hidden = true;
            if (chatRefs?.input) chatRefs.input.focus();
        });
        actionRow.appendChild(dismissBtn);
        card.appendChild(actionRow);

        replayBanStageAnimation(overlay, "warning");
    }

    function applyBanLockoutState(banInfo, { showOverlay = true } = {}) {
        if (banCountdownTimer) {
            clearInterval(banCountdownTimer);
            banCountdownTimer = null;
        }
        activeBanInfo = banInfo && banInfo.blocked ? banInfo : null;
        if (!chatRefs) return;

        if (!activeBanInfo) {
            if (chatRefs.banBanner) chatRefs.banBanner.hidden = true;
            if (chatRefs.banOverlay) chatRefs.banOverlay.hidden = true;
            updateAccountUiBadges();
            updateCounterAndButton();
            return;
        }

        clearPendingEditState({ restoreDraft: false });
        updateAccountUiBadges();
        updateCounterAndButton();

        const syncCountdownText = () => {
            if (!activeBanInfo || !chatRefs) return;
            if (activeBanInfo.banType === "temp_ban" && activeBanInfo.banUntil) {
                const rem = Math.max(0, Date.parse(activeBanInfo.banUntil) - Date.now());
                const clockStr = formatBanRemainingClock(rem);
                if (chatRefs.banTimerValueEl) {
                    chatRefs.banTimerValueEl.textContent = rem > 0 ? clockStr : "00:00（解除確認できます）";
                }
                if (chatRefs.banBannerLabel) {
                    chatRefs.banBannerLabel.textContent =
                        rem > 0
                            ? `${activeBanInfo.stageLabel} ・ 残り ${clockStr}（過去の会話のみ閲覧可能）`
                            : "制限時間が終了しました（「詳細・復活申請」から解除確認できます）";
                }
                if (rem === 0 && banCountdownTimer) {
                    clearInterval(banCountdownTimer);
                    banCountdownTimer = null;
                }
            } else if (chatRefs.banBannerLabel) {
                chatRefs.banBannerLabel.textContent = `${activeBanInfo.stageLabel || "凍結中"}（過去の会話のみ閲覧可能）`;
            }
        };

        if (chatRefs.banBanner) {
            chatRefs.banBanner.hidden = false;
        }
        syncCountdownText();
        if (activeBanInfo.banType === "temp_ban" && activeBanInfo.banUntil) {
            banCountdownTimer = setInterval(syncCountdownText, 1000);
        }

        if (showOverlay && chatRefs.banOverlay) {
            renderBanOverlayCard();
            replayBanStageAnimation(chatRefs.banOverlay, activeBanInfo.banType || "freeze");
        }
    }

    function lockWorkspace(noticeText) {
        if (banCountdownTimer) {
            clearInterval(banCountdownTimer);
            banCountdownTimer = null;
        }
        activeBanInfo = null;
        chatHistory = [];
        santaThoughtNotes = [];
        authSession = { token: null, aesKey: null };
        isSending = false;
        webSearchEnabled = true;
        activeCacheBars = [];
        turnDomRows = new Map();
        editTurnButtons = [];
        deleteTurnButtons = [];
        pendingEditState = null;
        nextTurnId = 1;
        cachedClientLocation = null;
        currentConversationId = null;
        currentConversationOwnerSub = null;
        accountState = {
            accountToken: null,
            user: null,
            conversations: [],
            loading: false,
            errorText: "",
            noticeText: "",
        };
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
    function waitWithOnlineWake(ms) {
        return new Promise((resolve) => {
            if (ms <= 0) {
                resolve();
                return;
            }
            const timer = setTimeout(() => {
                window.removeEventListener("online", onOnline);
                resolve();
            }, ms);
            function onOnline() {
                clearTimeout(timer);
                window.removeEventListener("online", onOnline);
                resolve();
            }
            window.addEventListener("online", onOnline, { once: true });
        });
    }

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

        const unlockOnce = async (timeoutMs) => {
            const deviceId = await resolveOrCreateGuestDeviceId();
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort("UNLOCK_TIMEOUT"), timeoutMs);
            try {
                const response = await fetch(WORKER_URL, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "unlock", password, ...(deviceId ? { deviceId } : {}) }),
                    signal: ctrl.signal,
                });
                if (response.status === 401) {
                    const err = new Error("パスワードが正しくありません。");
                    err.retryable = false;
                    throw err;
                }
                if (response.status === 403) {
                    const err = new Error("許可されていない送信元からのアクセスです。");
                    err.retryable = false;
                    throw err;
                }
                if (response.status === 429) {
                    const err = new Error("試行回数が上限に達しました。1分ほど待ってから再度お試しください。");
                    err.retryable = false;
                    throw err;
                }
                if (!response.ok) {
                    const err = new Error("北極ゲートとの通信に失敗しました。しばらくしてからお試しください。");
                    err.retryable = response.status >= 500;
                    throw err;
                }
                return response.json();
            } catch (err) {
                if (err && typeof err === "object" && err.retryable === false) {
                    throw err;
                }
                const netErr = new Error("AIゲートウェイからの応答が一時的にタイムアウトまたは混雑により失敗しました。");
                netErr.retryable = true;
                throw netErr;
            } finally {
                clearTimeout(timer);
            }
        };

        try {
            let data;
            try {
                if (typeof navigator !== "undefined" && navigator.onLine === false) {
                    const offlineErr = new Error("オフライン状態です。");
                    offlineErr.retryable = true;
                    throw offlineErr;
                }
                data = await unlockOnce(CONNECT_TIMEOUT_MS);
            } catch (firstErr) {
                if (!firstErr?.retryable) {
                    throw firstErr;
                }
                const startedOffline = typeof navigator !== "undefined" && navigator.onLine === false;
                const deadline = Date.now() + RETRY_WINDOW_MS;
                let countdownTimer = null;
                const updateUnlockRetryUi = () => {
                    const secs = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
                    if (labelEl) labelEl.textContent = `5秒後リトライ (${secs}s)...`;
                    authError.textContent = startedOffline
                        ? `現在オフライン状態です。接続復帰をお待ちください（あと ${secs} 秒後に1回だけ自動で再試行します）...`
                        : `AIサーバー側が一時的に混み合っています（${secs} 秒待機したあと1回だけ自動で再試行します）...`;
                    authError.hidden = false;
                };
                updateUnlockRetryUi();
                countdownTimer = setInterval(updateUnlockRetryUi, 250);
                try {
                    if (startedOffline) {
                        await waitWithOnlineWake(RETRY_WINDOW_MS);
                    } else {
                        await new Promise((resolve) => setTimeout(resolve, RETRY_WINDOW_MS));
                    }
                } finally {
                    clearInterval(countdownTimer);
                }

                if (labelEl) labelEl.textContent = "1回再試行中...";
                authError.textContent = "5秒待機後の再接続を1回だけ試行しています...";
                try {
                    data = await unlockOnce(CONNECT_TIMEOUT_MS);
                    authError.hidden = true;
                } catch (retryErr) {
                    if (!retryErr?.retryable) {
                        throw retryErr;
                    }
                    throw new Error("5秒後の再試行でもAIゲートウェイに接続できませんでした。少し時間をおいて再度お試しください。");
                }
            }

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
            if (triggerChristmasSparkleBurst) triggerChristmasSparkleBurst();
            if (pendingRedirectTicket) {
                const ticket = pendingRedirectTicket;
                pendingRedirectTicket = "";
                void completeRedirectTicketLogin(ticket);
            } else if (pendingRedirectError) {
                const errReason = pendingRedirectError;
                pendingRedirectError = "";
                accountState.errorText = `Googleログインリダイレクトでエラーが発生しました（${errReason}）。`;
                openAccountModal();
            }
        } catch (error) {
            authError.textContent = error instanceof Error ? error.message : "認証に失敗しました。";
            authError.hidden = false;
            passwordInput.focus();
            passwordInput.select();
        } finally {
            isUnlocking = false;
            unlockButton.disabled = false;
            if (labelEl) labelEl.textContent = "聖夜の北極扉を開く";
        }
    }

    async function fetchWorkerChatStream(encryptedPayload, { connectTimeoutMs, onPhase, onSlowNotice } = {}) {
        const attemptCtrl = new AbortController();
        let idleTimer = null;
        const resetIdleTimer = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => attemptCtrl.abort("STREAM_IDLE_TIMEOUT"), STREAM_IDLE_TIMEOUT_MS);
        };
        const connectTimer = setTimeout(() => attemptCtrl.abort("CLIENT_CONNECT_TIMEOUT"), connectTimeoutMs || CONNECT_TIMEOUT_MS);
        const slowTimer = typeof onSlowNotice === "function" ? setTimeout(onSlowNotice, 4_500) : null;

        try {
            const bodyPayload = {
                action: "chat",
                iv: encryptedPayload.iv,
                ciphertext: encryptedPayload.ciphertext,
            };
            const response = await fetch(WORKER_URL, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${authSession.token}`,
                },
                body: JSON.stringify(bodyPayload),
                signal: attemptCtrl.signal,
            });
            clearTimeout(connectTimer);

            if (response.status === 401) {
                const authErr = new Error("AUTH_EXPIRED");
                authErr.code = "AUTH_EXPIRED";
                authErr.retryable = false;
                throw authErr;
            }
            if (response.status === 429) {
                const quotaErr = new Error("RATE_LIMITED");
                quotaErr.code = "RATE_LIMITED";
                quotaErr.retryable = true;
                throw quotaErr;
            }
            if (response.status === 400 || response.status === 403) {
                const badErr = new Error(`HTTP_${response.status}`);
                badErr.retryable = false;
                throw badErr;
            }
            if (!response.ok) {
                const srvErr = new Error(`HTTP_${response.status}`);
                srvErr.retryable = true;
                throw srvErr;
            }

            resetIdleTimer();
            let finalResult = null;
            const contentType = (response.headers.get("Content-Type") || "").toLowerCase();

            if (contentType.includes("application/x-ndjson") && response.body) {
                const reader = response.body.getReader();
                const decoder = new TextDecoder();
                let buffer = "";

                while (true) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    resetIdleTimer();
                    buffer += decoder.decode(value, { stream: true });

                    let newlineIndex;
                    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
                        const line = buffer.slice(0, newlineIndex).trim();
                        buffer = buffer.slice(newlineIndex + 1);
                        if (!line) continue;

                        const evt = JSON.parse(line);
                        if (evt?.type === "heartbeat") {
                            continue;
                        } else if (evt?.type === "phase" && typeof onPhase === "function") {
                            await onPhase(evt.mode, Boolean(evt.fallback));
                        } else if (evt?.type === "result") {
                            finalResult = evt;
                        }
                    }
                }

                const tail = buffer.trim();
                if (tail) {
                    const evt = JSON.parse(tail);
                    if (evt?.type === "heartbeat") {
                        // keepalive ignored cleanly
                    } else if (evt?.type === "phase" && typeof onPhase === "function") {
                        await onPhase(evt.mode, Boolean(evt.fallback));
                    } else if (evt?.type === "result") {
                        finalResult = evt;
                    }
                }
            } else {
                finalResult = await response.json();
            }

            if (!finalResult || finalResult.ok === false || !finalResult?.encrypted || !finalResult?.iv || !finalResult?.ciphertext) {
                if (finalResult?.status === 429) {
                    const rateErr = new Error("RATE_LIMITED");
                    rateErr.code = "RATE_LIMITED";
                    rateErr.retryable = true;
                    throw rateErr;
                }
                if (finalResult?.ok === false && finalResult.status >= 500) {
                    const upErr = new Error("UPSTREAM_UNAVAILABLE");
                    upErr.code = "UPSTREAM_UNAVAILABLE";
                    upErr.retryable = true;
                    throw upErr;
                }
                const badPayloadErr = new Error("INVALID_ENCRYPTED_RESPONSE");
                badPayloadErr.retryable = false;
                throw badPayloadErr;
            }

            const decrypted = await decryptJsonPayload(
                authSession.aesKey,
                finalResult.iv,
                finalResult.ciphertext
            );

            if (decrypted?.banned && decrypted?.banInfo) {
                return { decrypted, replyText: "", banned: true, banInfo: decrypted.banInfo };
            }

            const replyText = String(decrypted?.reply || "").trim();
            if (!replyText) {
                const emptyErr = new Error("EMPTY_REPLY");
                emptyErr.retryable = true;
                throw emptyErr;
            }

            return {
                decrypted,
                replyText,
                warningBlocked: Boolean(decrypted?.warningBlocked),
                warningInfo: decrypted?.warningInfo || null,
            };
        } catch (err) {
            if (err && typeof err === "object" && err.retryable === false) {
                throw err;
            }
            const retryErr = err instanceof Error ? err : new Error("RETRYABLE_NETWORK_ERROR");
            retryErr.retryable = true;
            throw retryErr;
        } finally {
            clearTimeout(connectTimer);
            if (idleTimer) clearTimeout(idleTimer);
            if (slowTimer) clearTimeout(slowTimer);
        }
    }

    function isClientWeatherQueryText(text) {
        const normalized = String(text || "").trim().normalize("NFKC");
        if (!normalized) return false;
        return /(?:天気|てんき|気象|予報|気温|最高気温|最低気温|降水|降水確率|風速|降雨|降雪|台風|寒波|猛暑|weather|forecast|temperature)|(?:今日|きょう|明日|あした|あさって|明後日|今週|週末|今夜|今|イブ|クリスマス|ここ|現在地|都|道|府|県|市|区|町|村).{0,10}(?:雨|雪|晴|曇|暑|寒)/i.test(
            normalized
        );
    }

    function hasExplicitClientJapanLocation(text) {
        const normalized = String(text || "").trim().normalize("NFKC");
        if (!normalized) return false;
        if (/(?:現在地|ここ|このあたり|この辺|今いる|いまいる|my\s+location|current\s+location|here)/i.test(normalized)) {
            return false;
        }
        const prefOrMajorRegex =
            /(?:北海道|青森|岩手|宮城|秋田|山形|福島|茨城|栃木|群馬|埼玉|千葉|東京|神奈川|新潟|富山|石川|福井|山梨|長野|岐阜|静岡|愛知|三重|滋賀|京都|大阪|兵庫|奈良|和歌山|鳥取|島根|岡山|広島|山口|徳島|香川|愛媛|高知|福岡|佐賀|長崎|熊本|大分|宮崎|鹿児島|沖縄|[一-龠ぁ-んァ-ヶー]{2,12}(?:市|区|町|村))/;
        return prefOrMajorRegex.test(normalized);
    }

    function shouldCollectClientLocation(rawText, historyList = []) {
        if (!isClientWeatherQueryText(rawText)) {
            const normalized = String(rawText || "").trim().normalize("NFKC");
            const isFollowUp =
                /^(?:明日|あした|あさって|明後日|今夜|今週|週末|これから|来週).{0,6}(?:は|って|も)?[？?]?$/i.test(
                    normalized
                );
            if (!isFollowUp || !Array.isArray(historyList) || historyList.length < 3) {
                return false;
            }
            let prevWeatherWithoutLoc = false;
            for (let i = historyList.length - 2; i >= 0; i -= 1) {
                if (historyList[i]?.role === "user") {
                    const prev = historyList[i]?.parts?.[0]?.text || "";
                    prevWeatherWithoutLoc = isClientWeatherQueryText(prev) && !hasExplicitClientJapanLocation(prev);
                    break;
                }
            }
            if (!prevWeatherWithoutLoc) return false;
        }
        return !hasExplicitClientJapanLocation(rawText);
    }

    async function tryResolveClientLocation() {
        const now = Date.now();
        if (cachedClientLocation && now - cachedClientLocation.fetchedAt < 300_000) {
            return {
                lat: cachedClientLocation.lat,
                lon: cachedClientLocation.lon,
                source: "browser_geolocation",
            };
        }
        if (
            typeof navigator === "undefined" ||
            !navigator.geolocation ||
            typeof navigator.geolocation.getCurrentPosition !== "function"
        ) {
            return null;
        }
        return new Promise((resolve) => {
            let settled = false;
            const finish = (val) => {
                if (settled) return;
                settled = true;
                resolve(val);
            };
            const fallbackTimer = setTimeout(() => finish(null), 5000);
            try {
                navigator.geolocation.getCurrentPosition(
                    (pos) => {
                        clearTimeout(fallbackTimer);
                        const lat = Number(pos?.coords?.latitude);
                        const lon = Number(pos?.coords?.longitude);
                        if (Number.isFinite(lat) && Number.isFinite(lon)) {
                            cachedClientLocation = { lat, lon, fetchedAt: Date.now() };
                            finish({ lat, lon, source: "browser_geolocation" });
                        } else {
                            finish(null);
                        }
                    },
                    () => {
                        clearTimeout(fallbackTimer);
                        finish(null);
                    },
                    {
                        enableHighAccuracy: false,
                        timeout: 4500,
                        maximumAge: 180000,
                    }
                );
            } catch {
                clearTimeout(fallbackTimer);
                finish(null);
            }
        });
    }

    async function sendMessage() {
        if (!chatRefs || isSending || isWorkspaceReadOnlyLocked() || !authSession.token || !authSession.aesKey) return;

        const rawText = chatRefs.input.value.trim();
        if (!rawText) return;
        if (rawText.length > MAX_INPUT_LENGTH) {
            updateCounterAndButton();
            return;
        }

        if (pendingEditState) {
            const editTurnId = pendingEditState.turnId;
            clearPendingEditState({ restoreDraft: false });
            deleteConversationTurn(editTurnId);
        }

        const turnId = nextTurnId++;
        isSending = true;
        retirePreviousActionBars();
        chatRefs.input.value = "";
        autoResizeTextarea();
        chatRefs.input.disabled = true;
        updateCounterAndButton();

        appendMessageBubble(rawText, "user", { turnId });
        if (triggerChristmasSparkleBurst) triggerChristmasSparkleBurst();
        chatHistory.push({
            role: "user",
            parts: [{ text: rawText }],
            _turnId: turnId,
        });

        const recentHistory = buildRecentHistoryForApi(chatHistory);
        const baseJudgment = analyzeGiftRequest(rawText);
        const dialogContext = classifyUserDialogContext(rawText, baseJudgment);
        const judgment = {
            ...baseJudgment,
            intent: dialogContext.intent,
            emotionTone: dialogContext.emotionTone,
            recentThoughts: dialogContext.recentThoughts,
        };
        recordUserThoughtInMemory(rawText, dialogContext, turnId);

        const isSimpleToy =
            judgment.category === "一般的なおもちゃ" || judgment.category === "比較的安価なプレゼント";
        const hardLiveCue =
            /価格|値段|いくら|相場|発売|在庫|最新|今年|現在|今どこ|ランキング|ニュース|price|cost|latest|stock|release/i.test(
                rawText
            );
        const anyLiveCue =
            /最新|今年|現在|いま|価格|値段|いくら|相場|発売|ランキング|人気|在庫|ニュース|norad|フライト|レーダー|追跡|トラッカー|どこ|位置|場所|調べ|検索|price|cost|latest|current|where|track|flight|news|search/i.test(
                rawText
            );
        const explicitNoSearch = hasExplicitNoSearchDirective(rawText);
        const searchEnabledForSend = webSearchEnabled;
        const needsRouting =
            searchEnabledForSend &&
            !explicitNoSearch &&
            judgment.intent !== "greeting" &&
            !(judgment.intent === "santa_thoughts" && !hardLiveCue) &&
            ((judgment.category !== "一般質問" && !isSimpleToy) ||
                (isSimpleToy && hardLiveCue) ||
                (judgment.category === "一般質問" && anyLiveCue));

        const initialMode = needsRouting ? "routing" : "local";

        const thinkingRow = createThinkingElement(initialMode, judgment.intent);
        chatRefs.messages.appendChild(thinkingRow);
        thinkingRow.scrollIntoView({ behavior: "smooth", block: "end" });

        let phaseStartedAt = performance.now();
        let activeMode = initialMode;
        const waitMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        const switchPhaseWithDwell = async (nextMode, nextFallback) => {
            const normalizedNext =
                nextMode === "searching"
                    ? "searching"
                    : nextMode === "routing"
                    ? "routing"
                    : nextMode === "retrying"
                    ? "retrying"
                    : "local";
            if (normalizedNext !== activeMode) {
                const minDwell = activeMode === "routing" ? 450 : activeMode === "retrying" ? 200 : 950;
                const elapsed = performance.now() - phaseStartedAt;
                if (elapsed < minDwell) {
                    await waitMs(minDwell - elapsed);
                }
                phaseStartedAt = performance.now();
                activeMode = normalizedNext;
            }
            setThinkingPhase(thinkingRow, normalizedNext, nextFallback, judgment.intent);
            thinkingRow.scrollIntoView({ behavior: "smooth", block: "end" });
        };

        const runSingleChatAttempt = (encryptedPayload, connectTimeoutMs, enableSlowNotice) =>
            fetchWorkerChatStream(encryptedPayload, {
                connectTimeoutMs,
                onPhase: switchPhaseWithDwell,
                onSlowNotice: enableSlowNotice
                    ? () => {
                          if (activeMode !== "retrying") {
                              setThinkingPhase(thinkingRow, activeMode, false, judgment.intent, { slowNotice: true });
                          }
                      }
                    : null,
            });

        let clientLocation = null;
        try {
            const deviceId = await resolveOrCreateGuestDeviceId();
            clientLocation = shouldCollectClientLocation(rawText, recentHistory)
                ? await tryResolveClientLocation()
                : null;
            const encryptedPayload = await encryptJsonPayload(authSession.aesKey, {
                history: recentHistory,
                judgment,
                searchEnabled: searchEnabledForSend,
                ...(accountState.accountToken ? { accountToken: accountState.accountToken } : {}),
                ...(deviceId ? { deviceId } : {}),
                ...(clientLocation ? { clientLocation } : {}),
            });

            const runCountdownWait = async (durationMs, onTick, wakeOnline) => {
                const deadline = Date.now() + durationMs;
                const triggerTick = () => {
                    const secondsLeft = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
                    onTick(secondsLeft);
                };
                triggerTick();
                const timerId = setInterval(triggerTick, 250);
                try {
                    if (wakeOnline) {
                        await waitWithOnlineWake(durationMs);
                    } else {
                        await waitMs(durationMs);
                    }
                } finally {
                    clearInterval(timerId);
                }
            };

            let resultBundle = null;
            try {
                if (typeof navigator !== "undefined" && navigator.onLine === false) {
                    const offlineErr = new Error("OFFLINE");
                    offlineErr.retryable = true;
                    throw offlineErr;
                }
                resultBundle = await runSingleChatAttempt(encryptedPayload, CONNECT_TIMEOUT_MS, true);
            } catch (firstErr) {
                if (!firstErr?.retryable) {
                    throw firstErr;
                }

                // 1段階目: 初回エラー時は5秒間待機してから1回自動リトライ
                const startedOffline = typeof navigator !== "undefined" && navigator.onLine === false;
                activeMode = "retrying";
                phaseStartedAt = performance.now();
                await runCountdownWait(
                    RETRY_WINDOW_MS,
                    (secondsLeft) =>
                        setThinkingPhase(thinkingRow, "retrying", false, judgment.intent, {
                            secondsLeft,
                            isOffline: startedOffline,
                        }),
                    startedOffline
                );
                thinkingRow.scrollIntoView({ behavior: "smooth", block: "end" });
                setThinkingPhase(thinkingRow, "retrying", false, judgment.intent, { retryingNow: true });

                try {
                    resultBundle = await runSingleChatAttempt(encryptedPayload, CONNECT_TIMEOUT_MS, false);
                } catch (secondErr) {
                    if (!secondErr?.retryable) {
                        throw secondErr;
                    }

                    // 2段階目: 1分間の利用上限（RPM等）回復を待ってから自動でラストチャンスの思考を実行
                    activeMode = "cooldown";
                    phaseStartedAt = performance.now();
                    await runCountdownWait(
                        COOLDOWN_LAST_CHANCE_MS,
                        (secondsLeft) =>
                            setThinkingPhase(thinkingRow, "cooldown", false, judgment.intent, { secondsLeft }),
                        false
                    );
                    thinkingRow.scrollIntoView({ behavior: "smooth", block: "end" });
                    setThinkingPhase(thinkingRow, "cooldown", false, judgment.intent, { lastChanceNow: true });
                    resultBundle = await runSingleChatAttempt(encryptedPayload, CONNECT_TIMEOUT_MS, false);
                }
            }

            const settleRemaining = 850 - (performance.now() - phaseStartedAt);
            if (settleRemaining > 0 && activeMode !== "retrying" && activeMode !== "cooldown") {
                await waitMs(settleRemaining);
            }

            thinkingRow.remove();

            if (resultBundle.banned && resultBundle.banInfo) {
                chatHistory = chatHistory.filter((entry) => entry._turnId !== turnId);
                santaThoughtNotes = santaThoughtNotes.filter((item) => item.turnId !== turnId);
                const unsentRows = turnDomRows.get(turnId) || [];
                for (const r of unsentRows) {
                    r.remove();
                }
                turnDomRows.delete(turnId);
                updateCounterAndButton();
                applyBanLockoutState(resultBundle.banInfo, { showOverlay: true });
                return;
            }

            const { decrypted, replyText } = resultBundle;

            if (resultBundle.warningBlocked) {
                chatHistory = chatHistory.filter((entry) => entry._turnId !== turnId);
                santaThoughtNotes = santaThoughtNotes.filter((item) => item.turnId !== turnId);
                const unsentRows = turnDomRows.get(turnId) || [];
                for (const r of unsentRows) {
                    r.remove();
                }
                turnDomRows.delete(turnId);
                showSafetyWarningOverlay(resultBundle.warningInfo, replyText);
                appendMessageBubble(replyText, "bot", {
                    badge: "安全警告",
                    badgeIcon: "warning-shield",
                    isSafetyWarning: true,
                    warningInfo: resultBundle.warningInfo,
                });
                updateCounterAndButton();
                return;
            }

            if (isApprovedAccountActive() && !currentConversationOwnerSub) {
                currentConversationOwnerSub = accountState.user.sub;
            }

            const pres = buildBotResponsePresentation(decrypted, judgment.intent);

            chatHistory.push({
                role: "model",
                parts: [{ text: replyText }],
                _turnId: turnId,
                _savedMeta: {
                    badge: pres.badge || "",
                    badgeIcon: pres.badgeIcon || "",
                    searchQueries: Array.isArray(pres.searchQueries) ? pres.searchQueries : [],
                    searchSources: normalizeSearchSources(pres.searchSources),
                    searchFooterText: pres.searchFooterText || "",
                    searchFooterIcon: pres.searchFooterIcon || "",
                    searchFooterClass: pres.searchFooterClass || "",
                },
            });
            const botHistoryIndex = chatHistory.length - 1;

            appendMessageBubble(replyText, "bot", {
                ...pres,
                turnId,
                isFallback: false,
                botHistoryIndex,
                refreshContext: {
                    turnId,
                    history: recentHistory,
                    judgment,
                    ...(clientLocation ? { clientLocation } : {}),
                },
            });
            scheduleSaveCurrentConversation();
        } catch (err) {
            if (err?.code === "AUTH_EXPIRED") {
                thinkingRow.remove();
                lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
                return;
            }
            // 5秒間の再通信でも回復しなかった場合はエルフ予備回線で会話継続（同バブルからリトライ可能）
            thinkingRow.remove();
            const fallbackReply = buildElfFallbackReply(rawText, judgment);
            const isRateLimited = err?.code === "RATE_LIMITED";
            const isUpstreamBusy = err?.code === "UPSTREAM_UNAVAILABLE";
            const isOfflineNow = typeof navigator !== "undefined" && navigator.onLine === false;
            chatHistory.push({
                role: "model",
                parts: [{ text: fallbackReply }],
                _turnId: turnId,
            });
            const botHistoryIndex = chatHistory.length - 1;
            appendMessageBubble(fallbackReply, "bot", {
                badge: "エルフ予備回線",
                badgeIcon: "fallback-sleigh",
                searchFooterText: isRateLimited
                    ? searchEnabledForSend
                        ? "ネット検索・API上限：5秒後＆1分待機後の最終再試行でも回復待ちのため予備回線で応答"
                        : "API上限：5秒後＆1分待機後の最終再試行でも混雑・上限中のため予備回線で応答"
                    : isUpstreamBusy
                    ? "ネット検索：未実施（1分待機後のラストチャンスでもAIサーバー混雑のため予備回線で応答）"
                    : isOfflineNow
                    ? "ネット検索：未実施（オフライン継続のため予備回線で応答）"
                    : "ネット検索：未実施（5秒後＆1分待機後の再試行でもAPIエラーのため予備回線で応答）",
                searchFooterIcon: isRateLimited ? "search-pause" : isUpstreamBusy ? "lantern" : "antenna",
                searchFooterClass: isRateLimited || isUpstreamBusy ? "msg-search-footer--attempted" : "msg-search-footer--offline",
                turnId,
                isFallback: true,
                botHistoryIndex,
                refreshContext: {
                    turnId,
                    history: recentHistory,
                    judgment,
                    ...(clientLocation ? { clientLocation } : {}),
                },
            });
        } finally {
            isSending = false;
            if (chatRefs) {
                updateCounterAndButton();
                if (!isWorkspaceReadOnlyLocked() && typeof chatRefs.input.focus === "function") {
                    chatRefs.input.focus();
                }
            }
        }
    }

    // =========================================================================
    // 7.5 北極アカウント（Googleログイン・承認リクエスト・D1会話履歴保存）
    // =========================================================================
    function isApprovedAccountActive() {
        return Boolean(accountState?.accountToken && accountState?.user?.status === "approved");
    }

    function ensureGoogleSignInScript() {
        if (gsiScriptRequested || !googleClientIdConfig) return;
        if (typeof document === "undefined" || !document.head || typeof document.head.appendChild !== "function") {
            return;
        }
        if (window.google?.accounts?.id) {
            gsiScriptRequested = true;
            return;
        }
        gsiScriptRequested = true;
        const script = document.createElement("script");
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        script.defer = true;
        script.onload = () => {
            if (chatRefs?.accountModal && !chatRefs.accountModal.hidden && !accountState.user) {
                renderAccountModalContent();
            }
        };
        document.head.appendChild(script);
    }

    async function callAccountApi(op, payload = {}) {
        if (!authSession.token || !authSession.aesKey) {
            throw new Error("NO_SESSION");
        }
        const deviceId = await resolveOrCreateGuestDeviceId();
        const encryptedPayload = await encryptJsonPayload(authSession.aesKey, {
            op,
            ...(accountState.accountToken ? { accountToken: accountState.accountToken } : {}),
            ...(deviceId ? { deviceId } : {}),
            ...payload,
        });
        const response = await fetch(WORKER_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${authSession.token}`,
            },
            body: JSON.stringify({
                action: "account",
                iv: encryptedPayload.iv,
                ciphertext: encryptedPayload.ciphertext,
            }),
        });
        if (response.status === 401) {
            const authErr = new Error("AUTH_EXPIRED");
            authErr.code = "AUTH_EXPIRED";
            throw authErr;
        }
        const data = await response.json();
        if (!data?.encrypted || !data?.iv || !data?.ciphertext) {
            throw new Error(data?.error || `HTTP_${response.status}`);
        }
        const decrypted = await decryptJsonPayload(authSession.aesKey, data.iv, data.ciphertext);
        if (decrypted?.code === "ACCOUNT_AUTH_EXPIRED") {
            accountState.accountToken = null;
            accountState.user = null;
            accountState.conversations = [];
            updateAccountUiBadges();
        }
        return decrypted;
    }

    function buildPersistedMessagesSnapshot() {
        const snapshot = [];
        for (const item of chatHistory) {
            const role = item?.role === "model" ? "model" : item?.role === "user" ? "user" : null;
            const text = typeof item?.parts?.[0]?.text === "string" ? item.parts[0].text.trim() : "";
            if (!role || !text) continue;
            snapshot.push({
                role,
                text,
                ...(item?._savedMeta ? { meta: item._savedMeta } : {}),
            });
        }
        return snapshot;
    }

    function generateConversationId() {
        if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
            return `conv_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        }
        return `conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    }

    async function scheduleSaveCurrentConversation() {
        if (!isApprovedAccountActive() || isWorkspaceReadOnlyLocked() || chatHistory.length === 0) return;
        const activeSub = accountState.user?.sub || "";
        if (currentConversationOwnerSub && currentConversationOwnerSub !== activeSub) {
            return;
        }
        const snapshot = buildPersistedMessagesSnapshot();
        if (snapshot.length === 0) return;
        if (!currentConversationId) {
            currentConversationId = generateConversationId();
        }
        currentConversationOwnerSub = activeSub;
        const firstUserText = snapshot.find((m) => m.role === "user")?.text || "サンタさんとの会話";
        const title = firstUserText.trim().replace(/\s+/g, " ").slice(0, 48);
        try {
            const res = await callAccountApi("save_conversation", {
                conversationId: currentConversationId,
                title,
                messages: snapshot,
                thoughts: getRecentThoughtTexts(),
            });
            if (res?.ok && accountState.user?.status === "approved" && accountState.user?.sub === activeSub) {
                const listRes = await callAccountApi("list_conversations");
                if (listRes?.ok && Array.isArray(listRes.conversations) && accountState.user?.sub === activeSub) {
                    accountState.conversations = listRes.conversations;
                    if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
                        renderAccountModalContent();
                    }
                }
            }
        } catch (err) {
            if (err?.code === "AUTH_EXPIRED") {
                lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
            }
        }
    }

    async function deleteSavedConversationById(convId) {
        if (!isApprovedAccountActive() || isWorkspaceReadOnlyLocked() || !convId) return;
        try {
            const res = await callAccountApi("delete_conversation", { conversationId: convId });
            if (!res?.ok) return;
            accountState.conversations = accountState.conversations.filter((c) => c.id !== convId);
            if (currentConversationId === convId) {
                currentConversationId = null;
            }
            if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
                renderAccountModalContent();
            }
        } catch {
            // 非同期削除エラーは安全に無視
        }
    }

    async function loadSavedConversationIntoChat(convId) {
        if (!isApprovedAccountActive() || !convId || !chatRefs || isSending) return;
        accountState.loading = true;
        accountState.errorText = "";
        renderAccountModalContent();
        try {
            const res = await callAccountApi("load_conversation", { conversationId: convId });
            if (!res?.ok || !res?.conversation) {
                accountState.errorText = res?.error || "会話の読み込みに失敗しました。";
                return;
            }
            clearPendingEditState({ restoreDraft: false });
            chatHistory = [];
            santaThoughtNotes = [];
            activeCacheBars = [];
            turnDomRows = new Map();
            editTurnButtons = [];
            deleteTurnButtons = [];
            nextTurnId = 1;
            currentConversationId = res.conversation.id;
            currentConversationOwnerSub = accountState.user?.sub || null;
            chatRefs.messages.replaceChildren(chatRefs.welcomeRow);

            const loadedMessages = Array.isArray(res.conversation.messages) ? res.conversation.messages : [];
            let pairTurnId = null;
            for (const msg of loadedMessages) {
                const role = msg?.role === "model" ? "model" : msg?.role === "user" ? "user" : null;
                const text = typeof msg?.text === "string" ? msg.text.trim() : "";
                if (!role || !text) continue;
                if (role === "user") {
                    pairTurnId = nextTurnId++;
                    chatHistory.push({ role: "user", parts: [{ text }], _turnId: pairTurnId });
                    appendMessageBubble(text, "user", { turnId: pairTurnId });
                } else {
                    const useTurnId = pairTurnId || nextTurnId++;
                    const meta = msg?.meta && typeof msg.meta === "object" ? msg.meta : {};
                    chatHistory.push({
                        role: "model",
                        parts: [{ text }],
                        _turnId: useTurnId,
                        _savedMeta: meta,
                    });
                    appendMessageBubble(text, "bot", {
                        turnId: useTurnId,
                        badge: meta.badge || "保存済み履歴",
                        badgeIcon: meta.badgeIcon || "cloud-check",
                        isGrounded: Boolean(meta.searchSources?.length || meta.searchQueries?.length),
                        isLocal: !(meta.searchSources?.length || meta.searchQueries?.length),
                        searchQueries: Array.isArray(meta.searchQueries) ? meta.searchQueries : [],
                        searchSources: normalizeSearchSources(meta.searchSources),
                        searchFooterText: meta.searchFooterText || "北極クラウドから復元した会話です",
                        searchFooterIcon: meta.searchFooterIcon || "cloud-check",
                        searchFooterClass: meta.searchFooterClass || "msg-search-footer--local",
                    });
                    pairTurnId = null;
                }
            }

            const loadedThoughts = Array.isArray(res.conversation.thoughts) ? res.conversation.thoughts : [];
            for (const t of loadedThoughts) {
                if (typeof t === "string" && t.trim()) {
                    santaThoughtNotes.push({ text: t.trim(), turnId: null });
                }
            }

            updateCounterAndButton();
            chatRefs.accountModal.hidden = true;
            if (!isWorkspaceReadOnlyLocked()) {
                chatRefs.input.focus();
            }
        } catch (err) {
            if (err?.code === "AUTH_EXPIRED") {
                lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
                return;
            }
            accountState.errorText = "会話の読み込み中にエラーが発生しました。";
        } finally {
            accountState.loading = false;
            if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
                renderAccountModalContent();
            }
        }
    }

    function updateAccountUiBadges() {
        if (!chatRefs?.accountButton) return;
        const btn = chatRefs.accountButton;
        const user = accountState.user;
        btn.classList.remove("account-menu-button--approved", "account-menu-button--pending");

        if (isWorkspaceReadOnlyLocked()) {
            btn.classList.add("account-menu-button--pending");
            setIconLabel(
                btn,
                "snow-lock",
                user ? "閲覧専用（履歴）" : "制限・申請中",
                "ui-icon--sm"
            );
            if (chatRefs.storageHint) {
                chatRefs.storageHint.textContent = "利用制限・凍結中のため閲覧専用です";
            }
            return;
        }

        if (!user) {
            setIconLabel(btn, "santa-account", "保存ログイン", "ui-icon--sm");
            if (chatRefs.storageHint) {
                chatRefs.storageHint.textContent = "ゲスト利用中（リロードで完全消去）";
            }
            return;
        }

        if (user.status === "approved") {
            btn.classList.add("account-menu-button--approved");
            setIconLabel(btn, "cloud-check", "保存ON", "ui-icon--sm");
            if (chatRefs.storageHint) {
                chatRefs.storageHint.textContent = "北極クラウドへ会話履歴を自動保存中";
            }
            return;
        }

        btn.classList.add("account-menu-button--pending");
        setIconLabel(
            btn,
            "clock-wait",
            user.status === "pending" ? "承認待ち" : "利用申請",
            "ui-icon--sm"
        );
        if (chatRefs.storageHint) {
            chatRefs.storageHint.textContent = "承認待ち中はゲスト利用（リロードで消去）";
        }
    }

    async function applyCompletedAccountLogin(res) {
        if (!res?.ok || !res?.user) {
            const detail = res?.reason ? ` (${res.reason})` : "";
            accountState.errorText = `${res?.error || "Googleログインの確認に失敗しました。"}${detail}`;
            return false;
        }
        const prevLoggedSub = accountState.user?.sub || "";
        const prevOwnerSub = currentConversationOwnerSub;
        const switchedAccount =
            (prevLoggedSub && prevLoggedSub !== res.user.sub) ||
            (prevOwnerSub && prevOwnerSub !== res.user.sub);

        accountState.accountToken = res.accountToken;
        accountState.user = res.user;
        accountState.conversations = [];

        if (switchedAccount) {
            clearActiveChatWorkspaceView({ preserveOwner: false });
        }

        if (res.banInfo) {
            applyBanLockoutState(res.banInfo, { showOverlay: Boolean(res.banInfo.blocked) });
        }

        if (res.user.status === "approved") {
            const listRes = await callAccountApi("list_conversations");
            accountState.conversations = Array.isArray(listRes?.conversations) ? listRes.conversations : [];
            const canMigrateGuestChat =
                !switchedAccount &&
                !prevLoggedSub &&
                !prevOwnerSub &&
                !currentConversationId &&
                chatHistory.length > 0 &&
                !isWorkspaceReadOnlyLocked();
            if (canMigrateGuestChat) {
                currentConversationOwnerSub = res.user.sub;
                void scheduleSaveCurrentConversation();
            } else if (!currentConversationOwnerSub) {
                currentConversationOwnerSub = res.user.sub;
            }
        }
        updateAccountUiBadges();
        return true;
    }

    async function handleGoogleCredentialResponse(response) {
        const idToken = response?.credential;
        if (!idToken) {
            accountState.errorText = "Googleから認証情報を受け取れませんでした。ブラウザのポップアップ許可または「リダイレクト方式」をお試しください。";
            if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
                renderAccountModalContent();
            }
            return;
        }
        accountState.loading = true;
        accountState.errorText = "";
        accountState.noticeText = "";
        if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
            renderAccountModalContent();
        }
        try {
            const res = await callAccountApi("google_login", { idToken });
            await applyCompletedAccountLogin(res);
        } catch (err) {
            if (err?.code === "AUTH_EXPIRED") {
                lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
                return;
            }
            const errDetail = err instanceof Error && err.message ? err.message : "unknown";
            accountState.errorText = `ログイン通信中にエラーが発生しました（${errDetail}）。`;
        } finally {
            accountState.loading = false;
            if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
                renderAccountModalContent();
            }
        }
    }

    function handleGoogleInitError(err) {
        const errType = String(err?.type || "unknown");
        if (errType === "popup_closed") {
            accountState.errorText = "Googleログイン画面が途中で閉じられました。もう一度お試しいただくか、下の「画面リダイレクト方式」をお試しください。";
        } else if (errType === "popup_failed_to_open") {
            accountState.errorText = "ブラウザによりポップアップがブロックされました。下の「画面リダイレクト方式に切替」からログインしてください。";
        } else {
            accountState.errorText = `Googleログインの起動エラーが発生しました（${errType}）。下の「画面リダイレクト方式」もお試しいただけます。`;
        }
        if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
            renderAccountModalContent();
        }
    }

    async function completeRedirectTicketLogin(ticket) {
        if (!ticket || !authSession.token || !authSession.aesKey) return;
        openAccountModal();
        accountState.loading = true;
        accountState.errorText = "";
        renderAccountModalContent();
        try {
            const res = await callAccountApi("exchange_login_ticket", { ticket });
            await applyCompletedAccountLogin(res);
        } catch (err) {
            if (err?.code === "AUTH_EXPIRED") {
                lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
                return;
            }
            const errDetail = err instanceof Error && err.message ? err.message : "unknown";
            accountState.errorText = `リダイレクトログインの完了処理に失敗しました（${errDetail}）。`;
        } finally {
            accountState.loading = false;
            if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
                renderAccountModalContent();
            }
        }
    }

    function switchGoogleSignInMode(nextMode) {
        gsiAuthMode = nextMode === "redirect" ? "redirect" : "popup";
        gsiInitializedKey = "";
        accountState.errorText = "";
        renderAccountModalContent();
    }

    async function refreshAccountStatusAndLists() {
        if (!accountState.accountToken) return;
        accountState.loading = true;
        accountState.errorText = "";
        renderAccountModalContent();
        try {
            const res = await callAccountApi("account_status");
            if (res?.ok && res?.user) {
                accountState.user = res.user;
                if (res.banInfo) {
                    applyBanLockoutState(res.banInfo, { showOverlay: false });
                }
                if (res.user.status === "approved") {
                    const listRes = await callAccountApi("list_conversations");
                    accountState.conversations = Array.isArray(listRes?.conversations) ? listRes.conversations : [];
                }
                updateAccountUiBadges();
            }
        } catch (err) {
            if (err?.code === "AUTH_EXPIRED") {
                lockWorkspace("セッションの有効期限が切れました。もう一度パスワードを入力してください。");
                return;
            }
            accountState.errorText = "最新情報の取得に失敗しました。";
        } finally {
            accountState.loading = false;
            if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
                renderAccountModalContent();
            }
        }
    }

    function logoutPolarAccountToGuest() {
        accountState = {
            accountToken: null,
            user: null,
            conversations: [],
            loading: false,
            errorText: "",
            noticeText: "ログアウトし、表示中の履歴をクリアしてゲスト利用に戻りました。",
        };
        gsiInitializedKey = "";
        if (typeof window !== "undefined" && window.google?.accounts?.id?.disableAutoSelect) {
            try {
                window.google.accounts.id.disableAutoSelect();
            } catch {
                // Googleスクリプト未ロード時は無視
            }
        }
        clearActiveChatWorkspaceView({ preserveOwner: false });
        updateAccountUiBadges();
        if (chatRefs?.accountModal && !chatRefs.accountModal.hidden) {
            renderAccountModalContent();
        }
        void callAccountApi("check_ban_status")
            .then((res) => {
                if (res?.ok && res.banInfo) {
                    applyBanLockoutState(res.banInfo, { showOverlay: Boolean(res.banInfo.blocked) });
                }
            })
            .catch(() => {});
    }

    function openAccountModal() {
        if (!chatRefs?.accountModal) return;
        accountState.errorText = "";
        accountState.noticeText = "";
        chatRefs.accountModal.hidden = false;
        renderAccountModalContent();
        if (accountState.accountToken && accountState.user) {
            void refreshAccountStatusAndLists();
        }
    }

    function renderGoogleSignInSlot(slotEl) {
        if (!slotEl) return;
        if (!googleClientIdConfig) {
            const msg = document.createElement("p");
            msg.className = "polar-account-muted";
            msg.textContent = "Googleログイン設定が未設定です。";
            slotEl.appendChild(msg);
            return;
        }
        const mountBtn = () => {
            if (!window.google?.accounts?.id) return false;
            const desiredKey = `${googleClientIdConfig}:${gsiAuthMode}`;
            if (gsiInitializedKey !== desiredKey) {
                if (gsiAuthMode === "redirect") {
                    window.google.accounts.id.initialize({
                        client_id: googleClientIdConfig,
                        ux_mode: "redirect",
                        login_uri: `${WORKER_URL}/auth/google/callback`,
                        use_fedcm_for_button: true,
                    });
                } else {
                    window.google.accounts.id.initialize({
                        client_id: googleClientIdConfig,
                        ux_mode: "popup",
                        callback: handleGoogleCredentialResponse,
                        use_fedcm_for_button: true,
                        error_callback: handleGoogleInitError,
                    });
                }
                gsiInitializedKey = desiredKey;
            }
            slotEl.replaceChildren();
            window.google.accounts.id.renderButton(slotEl, {
                theme: "outline",
                size: "large",
                shape: "pill",
                text: "signin_with",
                locale: "ja",
                width: 260,
            });
            return true;
        };

        if (!mountBtn()) {
            const waitNote = document.createElement("p");
            waitNote.className = "polar-account-muted";
            waitNote.textContent = "Googleログインボタンを読み込んでいます…";
            slotEl.appendChild(waitNote);
            let tries = 0;
            const pollId = setInterval(() => {
                tries += 1;
                if (mountBtn() || tries >= 25 || !chatRefs?.accountModal || chatRefs.accountModal.hidden) {
                    clearInterval(pollId);
                }
            }, 200);
        }
    }

    function renderAccountModalContent() {
        if (!chatRefs?.accountModalCard) return;
        const card = chatRefs.accountModalCard;
        card.replaceChildren();

        const header = document.createElement("div");
        header.className = "polar-account-header";

        const titleWrap = document.createElement("div");
        titleWrap.className = "polar-account-title";
        titleWrap.appendChild(buildUiIconSvg("santa-account", "ui-icon--md"));
        const titleSpan = document.createElement("span");
        titleSpan.textContent = "北極アカウント・会話履歴";
        titleWrap.appendChild(titleSpan);

        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.className = "polar-account-close-btn";
        closeBtn.setAttribute("aria-label", "閉じる");
        closeBtn.appendChild(buildUiIconSvg("cancel-x", "ui-icon--sm"));
        closeBtn.addEventListener("click", () => {
            chatRefs.accountModal.hidden = true;
        });

        header.appendChild(titleWrap);
        header.appendChild(closeBtn);
        card.appendChild(header);

        if (accountState.errorText) {
            const errBox = document.createElement("p");
            errBox.className = "polar-account-alert polar-account-alert--error";
            errBox.textContent = accountState.errorText;
            card.appendChild(errBox);
        }
        if (accountState.noticeText) {
            const okBox = document.createElement("p");
            okBox.className = "polar-account-alert polar-account-alert--notice";
            okBox.textContent = accountState.noticeText;
            card.appendChild(okBox);
        }

        const user = accountState.user;

        // 1. 未ログイン（ゲスト状態）
        if (!user) {
            const guestCard = document.createElement("div");
            guestCard.className = "polar-account-section";

            const desc = document.createElement("p");
            desc.className = "polar-account-desc";
            desc.textContent =
                "ログインしなくてもこのままゲストとしてチャットできます（リロードで会話は消去）。会話を保存したい場合は Google アカウントでログインして利用申請を行ってください。";
            guestCard.appendChild(desc);

            const gsiFrame = document.createElement("div");
            gsiFrame.className = "polar-gsi-frame";
            const gsiTitle = document.createElement("span");
            gsiTitle.className = "polar-gsi-frame__label";
            gsiTitle.textContent =
                gsiAuthMode === "redirect"
                    ? "画面リダイレクト方式でログイン（Googleへ移動）"
                    : "北極クラウド保存・承認制ログイン";
            const gsiSlot = document.createElement("div");
            gsiSlot.id = "google-signin-btn-slot";
            gsiSlot.className = "polar-gsi-slot";
            gsiFrame.appendChild(gsiTitle);
            gsiFrame.appendChild(gsiSlot);
            guestCard.appendChild(gsiFrame);

            const modeBox = document.createElement("div");
            modeBox.className = "polar-login-mode-box";
            const modeToggleBtn = document.createElement("button");
            modeToggleBtn.type = "button";
            modeToggleBtn.className = "polar-mode-switch-btn";
            if (gsiAuthMode === "redirect") {
                modeToggleBtn.textContent = "標準ポップアップ方式に戻す";
                modeToggleBtn.addEventListener("click", () => switchGoogleSignInMode("popup"));
                const redirectNote = document.createElement("p");
                redirectNote.className = "polar-account-muted";
                redirectNote.textContent = `※リダイレクト方式を使う場合は Google Cloud の「承認済みのリダイレクト URI」に ${WORKER_URL}/auth/google/callback を登録してください（戻り後に安全のためパスワードを1回再入力して完了します）。`;
                modeBox.appendChild(modeToggleBtn);
                modeBox.appendChild(redirectNote);
            } else {
                modeToggleBtn.textContent = "ポップアップが開かない時は「リダイレクト方式」に切替";
                modeToggleBtn.addEventListener("click", () => switchGoogleSignInMode("redirect"));
                modeBox.appendChild(modeToggleBtn);
            }
            guestCard.appendChild(modeBox);

            card.appendChild(guestCard);
            renderGoogleSignInSlot(gsiSlot);
            return;
        }

        // ログイン済みユーザー情報バー
        const profileBar = document.createElement("div");
        profileBar.className = "polar-account-profile";
        const profInfo = document.createElement("div");
        profInfo.className = "polar-account-profile__info";
        const profName = document.createElement("strong");
        profName.textContent = user.name || user.email;
        const profEmail = document.createElement("span");
        profEmail.textContent = user.email;
        profInfo.appendChild(profName);
        profInfo.appendChild(profEmail);

        const logoutBtn = document.createElement("button");
        logoutBtn.type = "button";
        logoutBtn.className = "polar-account-ghost-btn";
        logoutBtn.textContent = "ログアウト";
        logoutBtn.disabled = accountState.loading;
        logoutBtn.addEventListener("click", logoutPolarAccountToGuest);

        profileBar.appendChild(profInfo);
        profileBar.appendChild(logoutBtn);
        card.appendChild(profileBar);

        // 2. 未承認（未申請 / 却下 / 承認待ち）
        if (user.status !== "approved") {
            const reqSection = document.createElement("div");
            reqSection.className = "polar-account-section";

            if (user.status === "pending") {
                const waitBox = document.createElement("div");
                waitBox.className = "polar-status-card";
                const waitHead = document.createElement("div");
                waitHead.className = "polar-status-card__head";
                setIconLabel(waitHead, "clock-wait", "承認待ち中です", "ui-icon--sm");
                const waitBody = document.createElement("p");
                waitBody.className = "polar-account-desc";
                waitBody.textContent = `申請理由：「${user.requestReason}」\n管理者が承認すると、この画面から会話履歴の保存が使えるようになります。`;
                const checkBtn = document.createElement("button");
                checkBtn.type = "button";
                checkBtn.className = "polar-primary-btn";
                checkBtn.textContent = accountState.loading ? "確認中…" : "承認状況を再確認";
                checkBtn.disabled = accountState.loading;
                checkBtn.addEventListener("click", refreshAccountStatusAndLists);

                waitBox.appendChild(waitHead);
                waitBox.appendChild(waitBody);
                waitBox.appendChild(checkBtn);
                reqSection.appendChild(waitBox);
                card.appendChild(reqSection);
                return;
            }

            if (user.status === "rejected") {
                const rejNote = document.createElement("p");
                rejNote.className = "polar-account-alert polar-account-alert--error";
                rejNote.textContent = "前回の利用申請は見送られました。必要であれば理由を改めて送信できます。";
                reqSection.appendChild(rejNote);
            }

            const form = document.createElement("form");
            form.className = "polar-request-form";

            const nameLabel = document.createElement("label");
            nameLabel.className = "polar-form-label";
            nameLabel.textContent = "お名前（ニックネーム可）";
            const nameInput = document.createElement("input");
            nameInput.type = "text";
            nameInput.maxLength = 60;
            nameInput.className = "polar-form-input";
            nameInput.value = user.name || "";

            const reasonLabel = document.createElement("label");
            reasonLabel.className = "polar-form-label";
            reasonLabel.textContent = "なぜログイン・利用したいですか？（管理者へ送信）";
            const reasonInput = document.createElement("textarea");
            reasonInput.rows = 3;
            reasonInput.maxLength = 300;
            reasonInput.required = true;
            reasonInput.className = "polar-form-textarea";
            reasonInput.placeholder = "例：クリスマスプレゼント相談の履歴を残して使いたいです！";

            const submitBtn = document.createElement("button");
            submitBtn.type = "submit";
            submitBtn.className = "polar-primary-btn";
            submitBtn.disabled = accountState.loading;
            submitBtn.textContent = accountState.loading ? "送信中…" : "利用リクエストを送信";

            form.appendChild(nameLabel);
            form.appendChild(nameInput);
            form.appendChild(reasonLabel);
            form.appendChild(reasonInput);
            form.appendChild(submitBtn);

            form.addEventListener("submit", async (evt) => {
                evt.preventDefault();
                const reasonVal = reasonInput.value.trim();
                if (reasonVal.length < 2) {
                    accountState.errorText = "利用したい理由を2文字以上で入力してください。";
                    renderAccountModalContent();
                    return;
                }
                accountState.loading = true;
                accountState.errorText = "";
                renderAccountModalContent();
                try {
                    const res = await callAccountApi("submit_request", {
                        displayName: nameInput.value.trim(),
                        reason: reasonVal,
                    });
                    if (!res?.ok || !res?.user) {
                        accountState.errorText = res?.error || "申請の送信に失敗しました。";
                    } else {
                        accountState.user = res.user;
                        accountState.noticeText = "利用リクエストを送信しました！管理者の承認をお待ちください。";
                        updateAccountUiBadges();
                    }
                } catch {
                    accountState.errorText = "申請の送信中にエラーが発生しました。";
                } finally {
                    accountState.loading = false;
                    renderAccountModalContent();
                }
            });

            reqSection.appendChild(form);
            card.appendChild(reqSection);
            return;
        }

        // 3. 承認済みユーザー（保存済み会話一覧・凍結時は閲覧専用）
        const historySection = document.createElement("div");
        historySection.className = "polar-account-section";
        const readOnlyLocked = isWorkspaceReadOnlyLocked();

        if (readOnlyLocked) {
            const lockedNotice = document.createElement("p");
            lockedNotice.className = "polar-account-alert polar-account-alert--error";
            lockedNotice.textContent = "現在制限・凍結中のため閲覧専用です。保存済みの過去の会話のみ開いて確認できます。";
            historySection.appendChild(lockedNotice);
        } else {
            const newConvBtn = document.createElement("button");
            newConvBtn.type = "button";
            newConvBtn.className = "polar-primary-btn";
            newConvBtn.textContent = "新しい会話を始める";
            newConvBtn.disabled = isSending;
            newConvBtn.addEventListener("click", () => {
                if (!chatRefs || isSending || isWorkspaceReadOnlyLocked()) return;
                clearActiveChatWorkspaceView({ preserveOwner: true });
                chatRefs.accountModal.hidden = true;
                chatRefs.input.focus();
            });
            historySection.appendChild(newConvBtn);
        }

        if (accountState.conversations.length === 0) {
            const emptyHist = document.createElement("p");
            emptyHist.className = "polar-account-muted";
            emptyHist.textContent = "まだ保存された会話はありません。メッセージを送信すると自動で保存されます。";
            historySection.appendChild(emptyHist);
        } else {
            const convList = document.createElement("div");
            convList.className = "polar-conv-list";
            for (const conv of accountState.conversations) {
                const row = document.createElement("div");
                row.className = `polar-conv-item${conv.id === currentConversationId ? " polar-conv-item--active" : ""}`;

                const openBtn = document.createElement("button");
                openBtn.type = "button";
                openBtn.className = "polar-conv-item__open";
                const titleEl = document.createElement("span");
                titleEl.className = "polar-conv-item__title";
                titleEl.textContent = conv.title;
                const metaEl = document.createElement("span");
                metaEl.className = "polar-conv-item__meta";
                const dateStr = conv.updatedAt ? conv.updatedAt.slice(0, 10) : "";
                metaEl.textContent = `${dateStr} ・ ${conv.messageCount}件`;
                openBtn.appendChild(titleEl);
                openBtn.appendChild(metaEl);
                openBtn.disabled = accountState.loading || isSending;
                openBtn.addEventListener("click", () => {
                    void loadSavedConversationIntoChat(conv.id);
                });

                const delBtn = document.createElement("button");
                delBtn.type = "button";
                delBtn.className = "polar-conv-item__delete";
                delBtn.setAttribute("aria-label", "保存履歴を削除");
                delBtn.appendChild(buildUiIconSvg("trash-erase", "ui-icon--sm"));
                delBtn.disabled = accountState.loading || readOnlyLocked;
                delBtn.addEventListener("click", () => {
                    void deleteSavedConversationById(conv.id);
                });

                row.appendChild(openBtn);
                row.appendChild(delBtn);
                convList.appendChild(row);
            }
            historySection.appendChild(convList);
        }

        card.appendChild(historySection);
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

    function restoreSessionAfterRedirectIfPresent() {
        let hashTicket = "";
        let hashError = "";
        try {
            if (typeof location !== "undefined" && typeof location.hash === "string" && location.hash) {
                const rawHash = location.hash.replace(/^#/, "");
                const params = new URLSearchParams(rawHash);
                if (params.has("santa_login") || params.has("santa_login_error")) {
                    hashTicket = String(params.get("santa_login") || "").trim();
                    hashError = String(params.get("santa_login_error") || "").trim();
                    if (typeof history !== "undefined" && typeof history.replaceState === "function") {
                        history.replaceState(null, "", `${location.pathname || ""}${location.search || ""}`);
                    }
                }
            }
        } catch {
            // ignore URL parsing error
        }

        if (hashTicket) {
            pendingRedirectTicket = hashTicket;
            if (authError) {
                authError.textContent = "Googleログインが完了しました。北極扉のパスワードを入力するとログインを続行します。";
                authError.hidden = false;
            }
        } else if (hashError && authError) {
            authError.textContent = `Googleログインエラーが返されました（${hashError}）。`;
            authError.hidden = false;
        }
    }

    initWinterCanvas();
    restoreSessionAfterRedirectIfPresent();
})();
