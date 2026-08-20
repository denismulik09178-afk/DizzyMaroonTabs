#!/usr/bin/env python3
"""
RADIK AI BOT — подключение к Pocket Option через WebSocket (SSID).

Поддерживает оба формата SSID:
  1) Классический:  42["auth",{"session":"...","isDemo":1,"uid":123,"platform":2}]
  2) Новый:         42["auth",{"sessionToken":"...","uid":"...","lang":"uk",...}]

Запуск:
    pip install -r requirements.txt
    python bot.py
"""

from __future__ import annotations

import os
import sys
import re
import json
import time
import logging
import threading
import statistics
import random
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from typing import Optional, Tuple, List

from dotenv import load_dotenv
from flask import Flask, jsonify, request
from flask_cors import CORS
import requests

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("radik-bot")

RAW_SSID = os.getenv("POCKET_SSID", "").strip()
DEMO = os.getenv("POCKET_DEMO", "true").lower() in ("1", "true", "yes")
API_PORT = int(os.getenv("API_PORT", "8765"))
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-2.0-flash")
SIGNAL_DURATION_SEC = int(os.getenv("SIGNAL_DURATION_SEC", "120"))
PAYOUT_CACHE_SEC = int(os.getenv("PAYOUT_CACHE_SEC", "30"))
MAX_PRICE_AGE_SEC = int(os.getenv("MAX_PRICE_AGE_SEC", "20"))
CANDLE_FETCH_TIMEOUT_SEC = int(os.getenv("CANDLE_FETCH_TIMEOUT_SEC", "8"))
SIGNAL_CANDIDATE_LIMIT = 3

# OTC-пары, доступность и payout которых подтверждаются Pocket Option в runtime.
OTC_PAIRS: List[str] = [
    "EURUSD_otc", "GBPUSD_otc", "USDJPY_otc", "AUDUSD_otc", "USDCAD_otc",
    "USDCHF_otc", "NZDUSD_otc", "EURGBP_otc", "EURJPY_otc", "GBPJPY_otc",
    "AUDJPY_otc", "EURCHF_otc", "AUDCAD_otc", "AUDNZD_otc", "CADJPY_otc",
    "CHFJPY_otc", "EURAUD_otc", "EURCAD_otc", "GBPAUD_otc", "GBPCAD_otc",
]


def normalize_ssid(raw: str, is_demo: bool) -> Tuple[str, dict]:
    if not raw:
        raise ValueError("POCKET_SSID пустой")

    m = re.search(r'42\s*\[\s*"auth"\s*,\s*(\{.*\})\s*\]', raw, re.DOTALL)
    if m:
        payload_str = m.group(1)
    else:
        payload_str = raw.strip()
        if not payload_str.startswith("{"):
            raise ValueError(f"Не удалось разобрать SSID: {raw[:80]}...")

    try:
        data = json.loads(payload_str)
    except json.JSONDecodeError as e:
        raise ValueError(f"SSID JSON битый: {e}") from e

    session = (
        data.get("session")
        or data.get("sessionToken")
        or data.get("token")
        or ""
    )
    if not session:
        raise ValueError("В SSID нет session / sessionToken")

    uid_raw = data.get("uid") or data.get("user_id") or 0
    try:
        uid = int(uid_raw)
    except (TypeError, ValueError):
        uid = 0

    if "isDemo" in data:
        is_demo_flag = int(bool(data["isDemo"]))
    else:
        is_demo_flag = 1 if is_demo else 0

    platform = int(data.get("platform") or 2)

    normalized = {
        "session": str(session),
        "isDemo": is_demo_flag,
        "uid": uid,
        "platform": platform,
    }
    for extra in ("lang", "currentUrl", "isChart", "isFastHistory", "isOptimized"):
        if extra in data:
            normalized[extra] = data[extra]
    normalized.setdefault("isFastHistory", True)
    normalized.setdefault("isOptimized", True)

    ssid_str = '42["auth",' + json.dumps(normalized, separators=(",", ":")) + "]"
    return ssid_str, normalized


try:
    SSID, SSID_META = normalize_ssid(RAW_SSID, DEMO)
    log.info(
        "SSID нормализован: uid=%s isDemo=%s session=%s...",
        SSID_META["uid"], SSID_META["isDemo"], SSID_META["session"][:12],
    )
except ValueError as e:
    log.error("❌ %s", e)
    sys.exit(1)

try:
    from pocketoptionapi.stable_api import PocketOption
    from pocketoptionapi import global_value
except ImportError:
    log.error(
        "Библиотека PocketOptionAPI-v2 не установлена.\n"
        "pip install git+https://github.com/Mastaaa1987/PocketOptionAPI-v2.git"
    )
    sys.exit(1)

api: Optional[PocketOption] = None
connected = False
last_balance: Optional[float] = None
last_error: Optional[str] = None
signal_lock = threading.Lock()
active_signal: Optional[dict] = None
recovery_count = 0
last_prices: dict[str, float] = {}
last_price_times: dict[str, float] = {}
payout_cache: dict[str, float] = {}
payout_cache_at = 0.0
market_lock = threading.Lock()
candle_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="candle-fetch")
_pair_cursor = 0


def _display_pair(raw: str) -> str:
    base = raw.replace("_otc", "").upper()
    if len(base) == 6:
        return f"{base[:3]}/{base[3:]}"
    return base


def _market_snapshot(active: str) -> dict:
    if not connected or api is None:
        raise RuntimeError(last_error or "Не подключено")

    ok = False
    for attempt in range(2):
        try:
            future = candle_executor.submit(
                api.get_candles, active, 60, count=60, count_request=1
            )
            ok = bool(future.result(timeout=CANDLE_FETCH_TIMEOUT_SEC))
            if ok:
                break
        except FutureTimeoutError:
            log.warning(
                "get_candles(%s) timeout after %ss",
                active,
                CANDLE_FETCH_TIMEOUT_SEC,
            )
        except Exception as exc:
            log.warning("get_candles(%s) attempt %s: %s", active, attempt + 1, exc)
        time.sleep(0.35)

    if not ok:
        raise RuntimeError(f"Не удалось получить свечи по {active}")

    market = global_value.pairs.get(active) or {}
    frame = market.get("dataframe")
    if frame is None or len(frame) < 8:
        raise RuntimeError(f"Недостаточно рыночных данных по {active}")

    closes = [float(v) for v in frame["close"].tail(30).tolist()]
    highs = [float(v) for v in frame["high"].tail(30).tolist()]
    lows = [float(v) for v in frame["low"].tail(30).tolist()]

    # The last candle close can lag behind the live quote by up to a full
    # minute. PocketOptionAPI also exposes the most recent tick in history.
    history = market.get("history") or []
    live_price = None
    live_timestamp = None
    for item in reversed(history):
        if isinstance(item, dict) and item.get("price") is not None:
            live_price = float(item["price"])
            live_timestamp = float(item.get("time") or 0)
            break
    if live_price is None:
        raise RuntimeError(f"Нет live-котировки по {active}")

    now = time.time()
    age = max(0.0, now - live_timestamp) if live_timestamp else None
    if age is not None and age > MAX_PRICE_AGE_SEC:
        raise RuntimeError(
            f"Котировка {active} устарела на {int(age)} сек."
        )
    last_prices[active] = live_price
    last_price_times[active] = now

    return {
        "active": active,
        "price": live_price,
        "price_age_sec": round(age, 2) if age is not None else None,
        "closes": closes,
        "highs": highs,
        "lows": lows,
        "trend": "up" if closes[-1] >= closes[-5] else "down",
        "volatility": statistics.pstdev(closes[-12:]) if len(closes) >= 12 else 0.0,
    }


def _cached_price(active: str) -> Optional[float]:
    if active in last_prices:
        return last_prices[active]
    market = global_value.pairs.get(active) or {}
    history = market.get("history") or []
    for item in reversed(history):
        if isinstance(item, dict) and item.get("price") is not None:
            return float(item["price"])
    frame = market.get("dataframe")
    if frame is not None and len(frame) > 0:
        try:
            return float(frame["close"].iloc[-1])
        except Exception:
            pass
    return None


def _normalize_payout(value) -> Optional[float]:
    if value is None:
        return None
    try:
        if isinstance(value, str):
            value = value.replace("%", "").replace(",", ".").strip()
        payout = float(value)
    except (TypeError, ValueError):
        return None
    # Some API versions return 0.92 instead of 92.
    if 0 < payout <= 1:
        payout *= 100
    if payout < 0 or payout > 100:
        return None
    return round(payout, 2)


def _refresh_payouts(force: bool = False) -> dict[str, float]:
    global payout_cache, payout_cache_at
    if not connected or api is None:
        return payout_cache
    if not force and payout_cache and time.time() - payout_cache_at < PAYOUT_CACHE_SEC:
        return payout_cache

    try:
        raw = api.get_payout()
        if isinstance(raw, str):
            raw = json.loads(raw)
        fresh: dict[str, float] = {}
        if isinstance(raw, list):
            for row in raw:
                if isinstance(row, (list, tuple)) and len(row) >= 6:
                    pair = str(row[1])
                    payout = _normalize_payout(row[5])
                    if payout is not None:
                        fresh[pair] = payout
                elif isinstance(row, dict):
                    pair = row.get("pair") or row.get("active") or row.get("symbol")
                    payout = _normalize_payout(
                        row.get("payout") or row.get("profit") or row.get("percent")
                    )
                    if pair and payout is not None:
                        fresh[str(pair)] = payout
        if fresh:
            payout_cache = fresh
            payout_cache_at = time.time()
    except Exception as exc:
        log.warning("Не удалось обновить payout: %s", exc)
    return payout_cache


def _payout_for(active: str) -> Optional[float]:
    return _refresh_payouts().get(active)


def _payout_label(value: Optional[float]) -> Optional[str]:
    return f"{value:g}%" if value is not None else None


def _local_analysis(snapshot: dict, recovery: int = 0) -> dict:
    closes = snapshot["closes"]
    if len(closes) < 10:
        raise RuntimeError("Мало данных для анализа")

    short_ma = statistics.mean(closes[-5:])
    long_ma = statistics.mean(closes[-15:]) if len(closes) >= 15 else statistics.mean(closes)
    momentum = closes[-1] - closes[-6] if len(closes) >= 6 else 0.0
    recent_high = max(closes[-10:])
    recent_low = min(closes[-10:])
    range_span = max(recent_high - recent_low, 1e-9)
    position = (closes[-1] - recent_low) / range_span

    score = 0.0
    reasons = []

    if short_ma > long_ma:
        score += 1.2
        reasons.append("короткая MA выше длинной")
    else:
        score -= 1.2
        reasons.append("короткая MA ниже длинной")

    if momentum > 0:
        score += 1.0
        reasons.append("положительный импульс")
    else:
        score -= 1.0
        reasons.append("отрицательный импульс")

    if position > 0.65:
        score -= 0.6
        reasons.append("цена у верхней границы")
    elif position < 0.35:
        score += 0.6
        reasons.append("цена у нижней границы")

    if recovery > 0:
        score *= -0.35

    direction = "ВВЕРХ" if score >= 0 else "ВНИЗ"
    confidence = int(max(55, min(92, 62 + abs(score) * 12)))
    reason = (
        f"Тех. анализ: {', '.join(reasons[:3])}. "
        f"Тренд {snapshot['trend']}, волатильность {snapshot['volatility']:.5f}."
    )
    return {"direction": direction, "confidence": confidence, "reason": reason, "source": "local"}


def _gemini_analysis(snapshot: dict, recovery: int = 0) -> dict:
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key:
        raise RuntimeError("GEMINI_API_KEY не настроен")

    prompt = (
        "Ты аналитик краткосрочных бинарных опционов. Только образовательный сигнал. "
        "Верни JSON без markdown: "
        '{"direction":"ВВЕРХ" или "ВНИЗ","confidence":number 0-100,'
        '"reason":"краткое объяснение на русском"}. '
        f"Пара: {snapshot['active']}; цена: {snapshot['price']}; "
        f"тренд: {snapshot['trend']}; волатильность: {snapshot['volatility']}; "
        f"closes: {snapshot['closes']}; recovery: {recovery}."
    )

    response = requests.post(
        f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent",
        params={"key": key},
        json={
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {"responseMimeType": "application/json"},
        },
        timeout=20,
    )
    response.raise_for_status()
    payload = response.json()
    text = payload["candidates"][0]["content"]["parts"][0]["text"].strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)

    result = json.loads(text)
    direction = result.get("direction")
    if direction not in ("ВВЕРХ", "ВНИЗ"):
        raise ValueError("ИИ вернул недопустимое направление")
    confidence = max(0, min(100, int(result.get("confidence", 0))))
    return {
        "direction": direction,
        "confidence": confidence,
        "reason": str(result.get("reason", "Анализ завершён")),
        "source": "gemini",
    }


def _analyze(snapshot: dict, recovery: int = 0) -> dict:
    try:
        return _gemini_analysis(snapshot, recovery)
    except Exception as exc:
        log.warning("Gemini недоступен (%s) — локальный анализ", type(exc).__name__)
        return _local_analysis(snapshot, recovery)


def connect_ws() -> bool:
    global api, connected, last_error, last_balance
    try:
        is_demo = bool(SSID_META.get("isDemo", 1))
        log.info("🔌 Подключение (demo=%s, uid=%s)...", is_demo, SSID_META.get("uid"))
        api = PocketOption(is_demo, SSID)
        result = api.connect()
        log.info("connect(): %s", result)
        time.sleep(2.5)

        balance = None
        for method_name in ("get_balance", "GetBalance", "getbalance"):
            method = getattr(api, method_name, None)
            if callable(method):
                try:
                    balance = method()
                    break
                except Exception:
                    continue

        if balance is not None:
            last_balance = float(balance)
            connected = True
            last_error = None
            log.info("✅ Подключено! Баланс: $%.2f", last_balance)
            return True

        last_error = "Баланс не получен (SSID устарел или формат не принят)"
        connected = False
        log.warning("⚠️ %s", last_error)
        return False
    except Exception as e:
        last_error = str(e)
        connected = False
        log.exception("❌ Ошибка подключения: %s", e)
        return False


def keep_alive():
    global last_balance, connected, last_error
    while True:
        time.sleep(25)
        if not api:
            continue
        try:
            bal = None
            for method_name in ("get_balance", "GetBalance", "getbalance"):
                method = getattr(api, method_name, None)
                if callable(method):
                    try:
                        bal = method()
                        break
                    except Exception:
                        continue
            if bal is not None:
                last_balance = float(bal)
                connected = True
                last_error = None
            else:
                connected = False
                last_error = "Потеряно соединение"
                log.warning("Переподключение...")
                connect_ws()
        except Exception as e:
            connected = False
            last_error = str(e)
            log.warning("keep-alive: %s — переподключаюсь", e)
            connect_ws()


app = Flask(__name__)
CORS(app)


class ProxyPrefixMiddleware:
    def __init__(self, application):
        self.application = application

    def __call__(self, environ, start_response):
        path = environ.get("PATH_INFO", "")
        for prefix in ("/api/bot", "/bot"):
            if path.startswith(prefix):
                environ["PATH_INFO"] = path[len(prefix):] or "/"
                break
        return self.application(environ, start_response)


app.wsgi_app = ProxyPrefixMiddleware(app.wsgi_app)


@app.before_request
def strip_proxy_prefix():
    for prefix in ("/api/bot", "/bot"):
        if request.path.startswith(prefix):
            request.environ["PATH_INFO"] = request.path[len(prefix):] or "/"
            break


@app.route("/pairs", methods=["GET"])
def pairs():
    payouts = _refresh_payouts(force=True)
    return jsonify({
        "payout": None,
        "duration_sec": SIGNAL_DURATION_SEC,
        "pairs": [
            {
                "raw": p,
                "pair": _display_pair(p),
                "payout": _payout_label(payouts.get(p)),
                "payout_available": p in payouts,
            }
            for p in OTC_PAIRS
        ],
    })


@app.route("/signal", methods=["GET"])
def signal():
    """Сигнал по OTC-паре с live-ценой и runtime payout."""
    global active_signal, recovery_count

    preferred = request.args.get("active") or request.args.get("pair")
    if preferred:
        preferred = preferred.strip()
        clean = preferred.upper().replace("/", "").replace(" ", "").replace("_OTC", "")
        if not preferred.endswith("_otc"):
            preferred = clean + "_otc"

    try:
        with signal_lock:
            last_exc: Optional[Exception] = None
            chosen = None
            snapshot = None
            analysis = None

            payouts = _refresh_payouts(force=True)
            candidates = []
            if preferred and preferred in OTC_PAIRS:
                candidates.append(preferred)
            rest = [p for p in OTC_PAIRS if p != preferred]
            # Prefer pairs with a verified current payout. Do not claim a
            # fixed 92% payout when Pocket Option reports something else.
            rest.sort(key=lambda pair: payouts.get(pair, -1), reverse=True)
            random.shuffle(rest[:1]) if rest else None
            candidates.extend(rest)

            for active in candidates[:SIGNAL_CANDIDATE_LIMIT]:
                try:
                    snapshot = _market_snapshot(active)
                    analysis = _analyze(snapshot, recovery_count)
                    chosen = active
                    break
                except Exception as exc:
                    last_exc = exc
                    log.warning("Сигнал %s: %s", active, exc)
                    continue

            if not chosen or not snapshot or not analysis:
                raise RuntimeError(f"Не удалось собрать сигнал: {last_exc}")

            payout = _payout_for(chosen)
            now = time.time()
            active_signal = {
                "id": f"sig-{int(now)}-{chosen}",
                "pair": _display_pair(chosen),
                "raw_pair": chosen,
                "direction": analysis["direction"],
                "confidence": analysis["confidence"],
                "expiry": f"{SIGNAL_DURATION_SEC // 60} мин",
                "duration_sec": SIGNAL_DURATION_SEC,
                "payout": _payout_label(payout),
                "payout_value": payout,
                "status": "ready",
                "entry_price": float(snapshot["price"]),
                "price_age_sec": snapshot.get("price_age_sec"),
                "close_price": None,
                "current_price": float(snapshot["price"]),
                "need_overlap": False,
                "overlap_direction": None,
                "recovery_count": recovery_count,
                "reason": analysis["reason"],
                "source": analysis.get("source", "local"),
                "created_at": now,
                "time": time.strftime("%H:%M:%S"),
                "message": "Сигнал готов. Отслеживание запущено автоматически.",
            }
            log.info(
                "📡 %s %s conf=%s entry=%s [%s]",
                active_signal["pair"], active_signal["direction"],
                active_signal["confidence"], active_signal["entry_price"],
                active_signal["source"],
            )
            return jsonify(active_signal)
    except Exception as exc:
        log.exception("/signal: %s", exc)
        return jsonify({
            "error": str(exc),
            "ai_available": bool(os.getenv("GEMINI_API_KEY", "").strip()),
        }), 503


@app.route("/price/<path:active>", methods=["GET"])
def price(active: str):
    active = active.strip()
    if not active.endswith("_otc"):
        clean = active.upper().replace("/", "").replace(" ", "")
        active = clean + "_otc"

    if active not in OTC_PAIRS:
        return jsonify({"error": f"Пара {active} не в списке OTC"}), 400

    try:
        try:
            snap = _market_snapshot(active)
            current = snap["price"]
        except Exception:
            raise
        return jsonify({
            "active": active,
            "pair": _display_pair(active),
            "price": float(current),
            "time": time.time(),
            "price_age_sec": snap.get("price_age_sec"),
            "stale": False,
        })
    except Exception as exc:
        return jsonify({"error": str(exc)}), 503


@app.route("/signal/result", methods=["POST"])
def signal_result():
    global active_signal, recovery_count

    if not active_signal:
        return jsonify({"error": "Нет активного сигнала"}), 400

    data = request.get_json(force=True) or {}
    entry_price = float(data.get("entry_price") or active_signal.get("entry_price") or 0)
    # Never settle from a browser-supplied or cached quote. Fetch a fresh
    # server-side live tick so delayed feed data cannot create a false result.
    try:
        close_price = _market_snapshot(active_signal["raw_pair"])["price"]
    except Exception as exc:
        return jsonify({"error": f"Свежая цена закрытия недоступна: {exc}"}), 503

    close_price = float(close_price)
    up = active_signal["direction"] == "ВВЕРХ"
    won = False if close_price == entry_price else (
        close_price > entry_price if up else close_price < entry_price
    )

    active_signal["entry_price"] = entry_price
    active_signal["close_price"] = close_price
    active_signal["current_price"] = close_price
    active_signal["status"] = "won" if won else "lost"
    active_signal["outcome"] = "win" if won else "lose"
    active_signal["won"] = won

    if won:
        active_signal["need_overlap"] = False
        active_signal["message"] = "Сигнал зашёл. Перекрытие не нужно."
        recovery_count = 0
    elif recovery_count < 2:
        recovery_count += 1
        active_signal["need_overlap"] = True
        active_signal["overlap_direction"] = "ВНИЗ" if up else "ВВЕРХ"
        active_signal["message"] = f"Сигнал не зашёл. Перекрытие {recovery_count}/2."
    else:
        active_signal["need_overlap"] = False
        active_signal["message"] = "Лимит перекрытий 2/2. Ждём новый сигнал."
        recovery_count = 0

    active_signal["recovery_count"] = recovery_count
    return jsonify(active_signal)


@app.route("/health", methods=["GET"])
def health():
    now = time.time()
    latest_price_at = max(last_price_times.values(), default=0.0)
    return jsonify({
        "status": "ok" if connected else "error",
        "ssid_loaded": True,
        "ssid_format": "sessionToken" if "sessionToken" in RAW_SSID else "session",
        "uid": SSID_META.get("uid"),
        "demo": bool(SSID_META.get("isDemo", 1)),
        "connected": connected,
        "ai_available": bool(os.getenv("GEMINI_API_KEY", "").strip()),
        "pairs_count": len(OTC_PAIRS),
        "payouts_loaded": len(payout_cache),
        "latest_price_age_sec": round(now - latest_price_at, 1) if latest_price_at else None,
        "error": last_error,
    })


@app.route("/balance", methods=["GET"])
def balance():
    if not connected or api is None:
        return jsonify({"error": last_error or "Не подключено"}), 503
    try:
        bal = None
        for method_name in ("get_balance", "GetBalance", "getbalance"):
            method = getattr(api, method_name, None)
            if callable(method):
                try:
                    bal = method()
                    break
                except Exception:
                    continue
        if bal is None:
            return jsonify({"error": "Баланс недоступен"}), 503
        return jsonify({"balance": float(bal), "demo": bool(SSID_META.get("isDemo", 1))})
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/buy", methods=["POST"])
def buy():
    if not connected or api is None:
        return jsonify({"error": last_error or "Не подключено"}), 503
    data = request.get_json(force=True) or {}
    active = data.get("active", "EURUSD_otc")
    direction = data.get("direction", "call")
    amount = float(data.get("amount", 1))
    duration = int(data.get("duration", 60))
    try:
        result = api.buy(active=active, direction=direction, amount=amount, duration=duration)
        return jsonify({"ok": True, "result": result})
    except TypeError:
        try:
            status, order_id = api.Buy(amount, active, direction, duration)
            return jsonify({"ok": bool(status), "order_id": order_id})
        except Exception as e:
            return jsonify({"error": str(e)}), 500
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@app.route("/ssid", methods=["GET"])
def show_ssid_meta():
    return jsonify({
        "uid": SSID_META.get("uid"),
        "isDemo": SSID_META.get("isDemo"),
        "platform": SSID_META.get("platform"),
        "session_preview": (SSID_META.get("session") or "")[:16] + "...",
        "raw_had_sessionToken": "sessionToken" in RAW_SSID,
    })


def main():
    log.info("=" * 60)
    log.info("RADIK AI BOT — WebSocket Pocket Option")
    log.info("Demo mode : %s", bool(SSID_META.get("isDemo")))
    log.info("UID       : %s", SSID_META.get("uid"))
    log.info("Session   : %s...", (SSID_META.get("session") or "")[:16])
    log.info("OTC pairs monitored: %s", len(OTC_PAIRS))
    log.info("=" * 60)

    if not connect_ws():
        log.error("Не удалось подключиться. Проверь SSID.")
    else:
        threading.Thread(target=keep_alive, daemon=True).start()

    log.info("🌐 HTTP API :%s  /health /pairs /signal /price/<pair> /signal/result", API_PORT)
    app.run(host="0.0.0.0", port=API_PORT, debug=False, use_reloader=False)


if __name__ == "__main__":
    main()
