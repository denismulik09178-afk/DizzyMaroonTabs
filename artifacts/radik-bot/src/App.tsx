import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';

const API_HEADERS = { 'Content-Type': 'application/json' };
const SIGNAL_SECONDS = 120;

type ConnectionStatus = 'connecting' | 'online' | 'offline';
type Phase = 'idle' | 'analyzing' | 'live' | 'result';
type Outcome = 'win' | 'lose';

type Signal = {
  id?: string | number;
  pair: string;
  raw_pair?: string;
  direction: string;
  confidence: number;
  expiry: string;
  payout: string;
  time: string;
  status: string;
  entry_price: number | null;
  message: string;
  reason?: string;
  duration_sec?: number;
};

type BackendResult = {
  outcome: Outcome | null;
  closePrice: number | null;
  recoveryCount: number;
  message: string;
};

type HistoryItem = {
  pair: string;
  direction: string;
  result: Outcome;
  time: string;
  entry?: number | null;
  close?: number | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function unwrapPayload(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  if (isRecord(value.data)) return value.data;
  if (isRecord(value.signal)) return value.signal;
  if (isRecord(value.result)) return value.result;
  return value;
}

function textValue(value: unknown, fallback = '') {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function isAiUnavailable(value: unknown) {
  const payloads = [value, unwrapPayload(value)];
  return payloads.some(candidate => {
    const payload = isRecord(candidate) ? candidate : {};
    const status = textValue(payload.status).toLowerCase();
    const error = textValue(payload.error).toLowerCase();
    const message = textValue(payload.message).toLowerCase();
    return payload.ai_available === false
      || payload.aiAvailable === false
      || status.includes('unavailable')
      || error.includes('ai unavailable')
      || message.includes('ии недоступ');
  });
}

function errorText(value: unknown, fallback: string) {
  const payload = unwrapPayload(value);
  const detail = payload.detail || payload.error || payload.message;
  return textValue(detail, fallback);
}

async function apiGet(path: string, params?: Record<string, string>) {
  const query = params ? `?${new URLSearchParams(params).toString()}` : '';
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 25_000);
  try {
    const response = await fetch(`${path}${query}`, {
      headers: API_HEADERS,
      signal: controller.signal,
    });
    const payload: unknown = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(errorText(payload, `Ошибка сервера: ${response.status}`));
      if (isAiUnavailable(payload)) error.name = 'AI_UNAVAILABLE';
      throw error;
    }
    return payload;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error('Pocket Option не ответил за 25 секунд. Попробуйте ещё раз.');
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function apiPost(path: string, body: Record<string, unknown>) {
  const response = await fetch(path, {
    method: 'POST',
    headers: API_HEADERS,
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(errorText(payload, `Ошибка сервера: ${response.status}`));
    if (isAiUnavailable(payload)) error.name = 'AI_UNAVAILABLE';
    throw error;
  }
  return payload;
}

function formatTime(date: Date) {
  return `${date.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZone: 'Europe/Moscow',
  })} MSK`;
}

function formatCountdown(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${remainder.toString().padStart(2, '0')}`;
}

function directionIsUp(direction: string) {
  const normalized = direction.toLowerCase();
  return normalized === 'вверх' || normalized === 'up' || normalized === 'call' || normalized === 'buy';
}

function directionLabel(direction: string) {
  return directionIsUp(direction) ? 'ВВЕРХ' : 'ВНИЗ';
}

function marketCodes(pair: string): [string, string] {
  const parts = pair.replace(/\s/g, '').replace(/_otc$/i, '').split('/');
  if (parts.length === 2) return [parts[0], parts[1]];
  const raw = pair.replace(/_otc$/i, '').replace(/[^a-zA-Z]/g, '').toUpperCase();
  return [raw.slice(0, 3) || 'FX', raw.slice(3, 6) || 'OTC'];
}

function toRawPair(pair: string, raw?: string): string {
  if (raw && raw.includes('_otc')) return raw;
  const clean = pair.replace(/\s/g, '').replace(/\//g, '').replace(/_otc$/i, '').toUpperCase();
  return `${clean}_otc`;
}

function normalizeSignal(value: unknown): Signal {
  const payload = unwrapPayload(value);
  const pair = textValue(payload.pair || payload.symbol);
  const direction = textValue(payload.direction || payload.signal);
  if (!pair || !direction) {
    throw new Error('Сервер не вернул полный сигнал');
  }
  return {
    id: typeof payload.id === 'string' || typeof payload.id === 'number' ? payload.id : undefined,
    pair,
    raw_pair: textValue(payload.raw_pair || payload.rawPair) || undefined,
    direction,
    confidence: numberValue(payload.confidence) ?? 0,
    expiry: textValue(payload.expiry || payload.expiration, '2 мин'),
    payout: textValue(payload.payout, '—'),
    time: textValue(payload.time, formatTime(new Date())),
    status: textValue(payload.status, 'ready'),
    entry_price: numberValue(payload.entry_price ?? payload.entryPrice),
    message: textValue(payload.message),
    reason: textValue(payload.reason || payload.explanation),
    duration_sec: numberValue(payload.duration_sec) ?? SIGNAL_SECONDS,
  };
}

function normalizeOutcome(value: unknown): Outcome | null {
  if (typeof value === 'boolean') return value ? 'win' : 'lose';
  const normalized = textValue(value).toLowerCase();
  if (['win', 'won', 'winner', 'profit', 'success', 'выигрыш', 'победа'].includes(normalized)) return 'win';
  if (['lose', 'loss', 'lost', 'loser', 'fail', 'failed', 'убыток', 'поражение'].includes(normalized)) return 'lose';
  return null;
}

function normalizeResult(value: unknown): BackendResult {
  const payload = unwrapPayload(value);
  const outcome = normalizeOutcome(
    payload.won ?? payload.outcome ?? payload.result ?? payload.win_loss ?? payload.status,
  );
  const recovery = numberValue(payload.recovery_count ?? payload.recoveryCount) ?? 0;
  return {
    outcome,
    closePrice: numberValue(
      payload.close_price ?? payload.closePrice ?? payload.final_close_price ?? payload.final_price,
    ),
    recoveryCount: Math.max(0, Math.min(2, Math.trunc(recovery))),
    message: textValue(payload.message),
  };
}

function formatPrice(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  if (value >= 100) return value.toFixed(3);
  if (value >= 10) return value.toFixed(4);
  return value.toFixed(5);
}

export default function App() {
  const [gateLeaving, setGateLeaving] = useState(false);
  const [gateDone, setGateDone] = useState(false);
  const [pocketId, setPocketId] = useState('');
  const [idError, setIdError] = useState('');
  const [participantId, setParticipantId] = useState('');

  const [clock, setClock] = useState(() => formatTime(new Date()));
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connecting');
  const [aiAvailable, setAiAvailable] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [signal, setSignal] = useState<Signal | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [countdown, setCountdown] = useState<number | null>(null);
  const [result, setResult] = useState<Outcome | null>(null);
  const [resultPending, setResultPending] = useState(false);
  const [closePrice, setClosePrice] = useState<number | null>(null);
  const [livePrice, setLivePrice] = useState<number | null>(null);
  const [recoveryCount, setRecoveryCount] = useState(0);
  const [copied, setCopied] = useState(false);
  const [apiError, setApiError] = useState('');
  const [resultError, setResultError] = useState('');
  const [history, setHistory] = useState<HistoryItem[]>([]);

  const timerEndRef = useRef<number | null>(null);
  const entryRef = useRef<number | null>(null);
  const rawPairRef = useRef<string>('');
  const resultRequestedRef = useRef(false);
  const pricePollRef = useRef<number | null>(null);
  const priceRequestRef = useRef(false);

  useEffect(() => {
    const interval = window.setInterval(() => setClock(formatTime(new Date())), 1000);
    return () => window.clearInterval(interval);
  }, []);

  const checkHealth = useCallback(async () => {
    setConnectionStatus('connecting');
    try {
      const payload = await apiGet('/api/bot/health');
      const data = unwrapPayload(payload);
      setConnectionStatus(data.connected === false ? 'offline' : 'online');
      const aiOff = isAiUnavailable(payload) || data.ai_available === false || data.aiAvailable === false;
      setAiAvailable(!aiOff);
    } catch {
      setConnectionStatus('offline');
      setAiAvailable(null);
    }
  }, []);

  useEffect(() => {
    void checkHealth();
    const t = window.setInterval(() => void checkHealth(), 30000);
    return () => window.clearInterval(t);
  }, [checkHealth]);

  const stopPricePoll = useCallback(() => {
    if (pricePollRef.current !== null) {
      window.clearInterval(pricePollRef.current);
      pricePollRef.current = null;
    }
  }, []);

  const startPricePoll = useCallback((rawPair: string) => {
    stopPricePoll();
    const tick = async () => {
      if (priceRequestRef.current) return;
      priceRequestRef.current = true;
      try {
        const payload = await apiGet(`/api/bot/price/${encodeURIComponent(rawPair)}`);
        const data = unwrapPayload(payload);
        const price = numberValue(data.price);
        if (price !== null) setLivePrice(price);
      } catch {
        // тихий ретрай
      } finally {
        priceRequestRef.current = false;
      }
    };
    void tick();
    pricePollRef.current = window.setInterval(() => void tick(), 1500);
  }, [stopPricePoll]);

  const finishSignal = useCallback(async () => {
    if (!signal || phase === 'result' || resultRequestedRef.current) return;
    resultRequestedRef.current = true;
    stopPricePoll();
    setPhase('result');
    setCountdown(null);
    setResult(null);
    setClosePrice(null);
    setResultError('');
    setResultPending(true);

    try {
      const payload = await apiPost('/api/bot/signal/result', {
        participant_id: participantId,
        signal_id: signal.id ?? null,
        pair: signal.pair,
        direction: signal.direction,
        entry_price: entryRef.current,
        close_price: livePrice,
        started_at: timerEndRef.current
          ? new Date(timerEndRef.current - (signal.duration_sec || SIGNAL_SECONDS) * 1000).toISOString()
          : null,
      });
      const resolved = normalizeResult(payload);
      setClosePrice(resolved.closePrice ?? livePrice);
      setRecoveryCount(resolved.recoveryCount);
      if (!resolved.outcome) {
        // локальный fallback, если сервер не вернул outcome
        const entry = entryRef.current;
        const close = resolved.closePrice ?? livePrice;
        if (entry !== null && close !== null) {
          const up = directionIsUp(signal.direction);
          const localWin = close === entry ? false : up ? close > entry : close < entry;
          setResult(localWin ? 'win' : 'lose');
          setHistory(items => [
            {
              pair: signal.pair,
              direction: signal.direction,
              result: localWin ? 'win' : 'lose',
              time: formatTime(new Date()).replace(' MSK', ''),
              entry,
              close,
            },
            ...items.slice(0, 7),
          ]);
          return;
        }
        setResultError(resolved.message || 'Сервер не вернул итог сделки.');
        return;
      }
      setResult(resolved.outcome);
      setHistory(items => [
        {
          pair: signal.pair,
          direction: signal.direction,
          result: resolved.outcome as Outcome,
          time: formatTime(new Date()).replace(' MSK', ''),
          entry: entryRef.current,
          close: resolved.closePrice ?? livePrice,
        },
        ...items.slice(0, 7),
      ]);
    } catch (error) {
      setResultError(error instanceof Error ? error.message : 'Не удалось получить итог сигнала');
    } finally {
      setResultPending(false);
    }
  }, [participantId, phase, signal, livePrice, stopPricePoll]);

  // Start tracking only after the signal is rendered in the live phase.
  useEffect(() => {
    if (phase !== 'live' || !signal) return;
    const rawPair = toRawPair(signal.pair, signal.raw_pair);
    rawPairRef.current = rawPair;
    startPricePoll(rawPair);
    return () => stopPricePoll();
  }, [phase, signal, startPricePoll, stopPricePoll]);

  // Таймер обратного отсчёта. It is driven by the absolute end timestamp,
  // not by repeated state decrements, so it cannot freeze at the initial value.
  useEffect(() => {
    if (phase !== 'live' || !signal || !timerEndRef.current) return;
    const update = () => {
      const end = timerEndRef.current;
      const remaining = end ? Math.max(0, Math.ceil((end - Date.now()) / 1000)) : 0;
      setCountdown(remaining);
      if (remaining <= 0) void finishSignal();
    };
    update();
    const interval = window.setInterval(update, 250);
    return () => window.clearInterval(interval);
  }, [phase, signal, finishSignal]);

  useEffect(() => () => stopPricePoll(), [stopPricePoll]);

  const handleGateSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const cleaned = pocketId.replace(/\D/g, '');
    if (cleaned.length < 6) {
      setIdError('Введите корректный ID (минимум 6 цифр)');
      return;
    }
    setIdError('');
    setParticipantId(cleaned);
    setGateLeaving(true);
    window.setTimeout(() => setGateDone(true), 720);
  }, [pocketId]);

  const handleExit = useCallback(() => {
    stopPricePoll();
    setGateDone(false);
    setGateLeaving(false);
    setPocketId('');
    setParticipantId('');
    setSignal(null);
    setPhase('idle');
    setCountdown(null);
    setResult(null);
    setResultPending(false);
    setClosePrice(null);
    setLivePrice(null);
    setRecoveryCount(0);
    setApiError('');
    setResultError('');
    resultRequestedRef.current = false;
  }, [stopPricePoll]);

  const handleGetSignal = useCallback(async () => {
    setLoading(true);
    setAnalyzing(true);
    setApiError('');
    setResultError('');
    setResult(null);
    setSignal(null);
    setPhase('analyzing');
    setCountdown(null);
    setClosePrice(null);
    setLivePrice(null);
    setRecoveryCount(0);
    resultRequestedRef.current = false;
    stopPricePoll();

    try {
      const payload = await apiGet('/api/bot/signal', { participant_id: participantId });
      const received = normalizeSignal(payload);
      if (received.entry_price === null) {
        throw new Error('Сервер не вернул цену входа');
      }

      setSignal(received);
      setAiAvailable(true);

       // Save tracking state before switching the rendered screen to live.
      entryRef.current = received.entry_price;
      const duration = received.duration_sec || SIGNAL_SECONDS;
      timerEndRef.current = Date.now() + duration * 1000;
      setLivePrice(received.entry_price);
      setPhase('live');
      setCountdown(duration);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Не удалось получить сигнал';
      setApiError(
        error instanceof Error && error.name === 'AI_UNAVAILABLE'
          ? 'ИИ временно недоступен, но локальный анализ должен работать. Попробуйте ещё раз.'
          : message,
      );
      setPhase('idle');
    } finally {
      setAnalyzing(false);
      setLoading(false);
    }
  }, [participantId, startPricePoll, stopPricePoll]);

  const handleCopyPair = useCallback(async () => {
    if (!signal) return;
    try {
      await navigator.clipboard.writeText(signal.pair);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = signal.pair;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  }, [signal]);

  const [baseCode, quoteCode] = signal ? marketCodes(signal.pair) : ['FX', 'OTC'];
  const isUp = signal ? directionIsUp(signal.direction) : true;
  const reason = signal?.reason || signal?.message;
  const priceDelta =
    livePrice !== null && entryRef.current !== null
      ? livePrice - entryRef.current
      : null;
  const priceMovingUp = priceDelta !== null ? priceDelta > 0 : null;
  const priceMovingDown = priceDelta !== null ? priceDelta < 0 : null;

  return (
    <>
      {!gateDone && (
        <div className={`welcome-gate${gateLeaving ? ' is-leaving' : ''}`}>
          <div className="gate-orbit gate-orbit-a" />
          <div className="gate-orbit gate-orbit-b" />
          <div className="gate-particle gate-particle-a" />
          <div className="gate-particle gate-particle-b" />
          <div className="gate-card">
            <div className="gate-brand">
              <span className="logo-orb" />
              <span>RADIK AI BOT</span>
            </div>
            <div className="gate-icon"><span className="gate-icon-core" /></div>
            <span className="gate-kicker">PRIVATE SIGNAL ACCESS</span>
            <h1>Добро пожаловать</h1>
            <p>Введите ID Pocket Option, чтобы открыть меню сигналов.</p>
            <form onSubmit={handleGateSubmit} className="id-entry-form">
              <label htmlFor="pocket-id">ID на Pocket Option</label>
              <div className="id-input-wrap">
                <span className="id-prefix">#</span>
                <input
                  id="pocket-id"
                  data-testid="input-pocket-id"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={9}
                  placeholder="000 000 000"
                  value={pocketId}
                  onChange={event => { setPocketId(event.target.value); setIdError(''); }}
                />
              </div>
              <span className="id-error" data-testid="text-id-error">{idError}</span>
              <button type="submit" data-testid="button-open-access" className="btn btn-glow btn-lg gate-submit">
                <span className="btn-shine" />
                <span className="btn-label">Открыть доступ</span>
              </button>
            </form>
            <div className="gate-safe">
              <span className="safe-dot" /> Данные только для доступа к меню
            </div>
          </div>
        </div>
      )}

      {gateDone && (
        <div className="app-shell">
          <div className="app-bg" />
          <header className="app-topbar">
            <div className="app-brand">
              <span className="logo-orb" />
              <span>RADIK <em>AI</em></span>
            </div>
            <div className="app-top-meta">
              <span className={`conn-pill ${connectionStatus}`} data-testid="status-connection">
                <i />
                {connectionStatus === 'online' ? 'ONLINE' : connectionStatus === 'connecting' ? 'CONNECTING' : 'OFFLINE'}
              </span>
              <span className={`ai-pill${aiAvailable === false ? ' unavailable' : ''}`} data-testid="status-ai">
                AI {aiAvailable === false ? 'OFF' : aiAvailable ? 'ON' : '—'}
              </span>
              <span className="clock-pill">{clock}</span>
              <button type="button" className="signal-menu-close" onClick={handleExit} title="Выйти">
                ✕
              </button>
            </div>
          </header>

          <main className="app-main">
            {phase === 'idle' && !analyzing && (
              <div className="stage-idle">
                <div className="idle-hero">
                  <h1>Сигналы · OTC</h1>
                  <p>
                    Бот показывает актуальную выплату Pocket Option для каждой OTC-пары,
                    выдаёт live-точку входа и сразу запускает таймер с отслеживанием цены.
                  </p>
                </div>
                <button
                  className="btn btn-glow btn-lg"
                  data-testid="button-get-signal"
                  onClick={() => void handleGetSignal()}
                  disabled={loading || connectionStatus === 'offline'}
                >
                  <span className="btn-shine" />
                  <span className="btn-label">{loading ? 'Загрузка...' : 'Получить сигнал'}</span>
                </button>
                {connectionStatus === 'offline' && (
                  <p className="stage-error">Бот оффлайн. Проверьте SSID и перезапустите python-bot.</p>
                )}
                {apiError && <p className="stage-error" data-testid="error-signal">{apiError}</p>}
              </div>
            )}

            {analyzing && (
              <div className="stage-analyzing" data-testid="status-analyzing">
                <div className="ai-spinner"><span /><span /><span /></div>
                <h2>Сканируем OTC-пары и проверяем live-данные...</h2>
                <p>Свечи · импульс · волатильность · выплата</p>
              </div>
            )}

            {signal && (phase === 'live' || phase === 'result') && !analyzing && (
              <div className={`signal-panel phase-${phase}`}>
                <div className="sig-pair-row">
                  <div className="sig-flags" aria-label={`Валюты ${baseCode} и ${quoteCode}`}>
                    <span className="currency-code">{baseCode}</span>
                    <span className="flag-slash">/</span>
                    <span className="currency-code">{quoteCode}</span>
                  </div>
                  <div className="sig-pair-info">
                    <strong data-testid="text-pair">{signal.pair}</strong>
                    <span className="sig-time">{signal.time}</span>
                  </div>
                  <button
                    type="button"
                    data-testid="button-copy-pair"
                    className={`copy-btn${copied ? ' copied' : ''}`}
                    onClick={() => void handleCopyPair()}
                    title="Скопировать пару"
                  >
                    {copied ? 'Скопировано' : 'Копировать'}
                  </button>
                </div>

                <div className={`sig-direction ${isUp ? 'up' : 'down'}`} data-testid="text-direction">
                  <span className="dir-arrow">{isUp ? '▲ UP' : '▼ DOWN'}</span>
                  <span className="dir-text">{directionLabel(signal.direction)}</span>
                  <span className="dir-badge" data-testid="text-confidence">{signal.confidence}%</span>
                </div>

                <div className="sig-chips">
                  <div className="chip">
                    <span>Вход</span>
                    <strong data-testid="text-entry-price">{formatPrice(signal.entry_price)}</strong>
                  </div>
                  <div className="chip">
                    <span>Сейчас</span>
                    <strong
                      data-testid="text-live-price"
                      className={
                        priceMovingUp ? 'price-up' : priceMovingDown ? 'price-down' : ''
                      }
                    >
                      {formatPrice(livePrice)}
                    </strong>
                  </div>
                  <div className="chip">
                    <span>Экспирация</span>
                    <strong>{signal.expiry}</strong>
                  </div>
                  <div className="chip">
                    <span>Выплата</span>
                    <strong>{signal.payout}</strong>
                  </div>
                  <div className="chip recovery-chip">
                    <span>Восстановление</span>
                    <strong data-testid="text-recovery-count">{recoveryCount} / 2</strong>
                  </div>
                </div>

                <div className="sig-reason">
                  <div className="reason-head"><span className="reason-dot" /> Почему заходим</div>
                  <p>{reason || 'Пояснение от модели не передано.'}</p>
                </div>

                <div className="no-trade-note">
                  Сделки не открываются автоматически. Откройте сделку вручную на платформе по этой паре.
                </div>

                {phase === 'live' && countdown !== null && (
                  <div className="sig-timer" data-testid="status-countdown">
                    <div className="timer-ring">
                      <svg viewBox="0 0 120 120" aria-hidden="true">
                        <circle cx="60" cy="60" r="52" className="ring-bg" />
                        <circle
                          cx="60"
                          cy="60"
                          r="52"
                          className="ring-fg"
                          style={{
                            strokeDasharray: `${2 * Math.PI * 52}`,
                            strokeDashoffset: `${2 * Math.PI * 52 * (1 - countdown / (signal.duration_sec || SIGNAL_SECONDS))}`,
                          }}
                        />
                      </svg>
                      <span className="timer-val">{formatCountdown(countdown)}</span>
                    </div>
                    <div className="live-track">
                      <div className="live-track-row">
                        <span>Цена входа</span>
                        <strong>{formatPrice(entryRef.current)}</strong>
                      </div>
                      <div className="live-track-row">
                        <span>Текущая цена</span>
                        <strong className={priceMovingUp ? 'price-up' : priceMovingDown ? 'price-down' : ''}>
                          {formatPrice(livePrice)}
                        </strong>
                      </div>
                      <div className="live-track-row">
                        <span>Δ</span>
                        <strong className={priceMovingUp ? 'price-up' : priceMovingDown ? 'price-down' : ''}>
                          {priceDelta === null
                            ? '—'
                            : `${priceDelta >= 0 ? '+' : ''}${formatPrice(Math.abs(priceDelta))}`}
                        </strong>
                      </div>
                    </div>
                    <p className="timer-hint">Отслеживание · авто-результат по истечении таймера</p>
                  </div>
                )}

                {phase === 'result' && (
                  <div className={`sig-result ${result || 'neutral'}`} data-testid="status-result">
                    <div className="result-burst" />
                    {resultPending ? (
                      <>
                        <div className="result-label">ОЖИДАНИЕ</div>
                        <p>Фиксируем финальную цену...</p>
                      </>
                    ) : result ? (
                      <>
                        <div className="result-label" data-testid="text-outcome">
                          {result === 'win' ? 'WIN' : 'LOSE'}
                        </div>
                        <p>
                          {result === 'win'
                            ? 'Сигнал отработал в плюс'
                            : 'Сигнал не зашёл'}
                        </p>
                      </>
                    ) : (
                      <>
                        <div className="result-label">НЕТ ИТОГА</div>
                        <p>{resultError || 'Сервер не вернул итог сигнала.'}</p>
                      </>
                    )}
                    <div className="result-details">
                      <span>Вход</span>
                      <strong>{formatPrice(entryRef.current)}</strong>
                    </div>
                    <div className="result-details">
                      <span>Финал</span>
                      <strong data-testid="text-close-price">{formatPrice(closePrice ?? livePrice)}</strong>
                    </div>
                    <div className="result-details">
                      <span>Восстановление</span>
                      <strong data-testid="text-result-recovery">{recoveryCount} / 2</strong>
                    </div>
                    {resultError && !resultPending && (
                      <p className="result-error" data-testid="error-result">{resultError}</p>
                    )}
                  </div>
                )}

                <div className="sig-actions">
                  {phase === 'result' && (
                    <button
                      className="btn btn-glow btn-lg"
                      data-testid="button-new-signal"
                      onClick={() => void handleGetSignal()}
                      disabled={loading || resultPending}
                    >
                      <span className="btn-shine" />
                      <span className="btn-label">{loading ? 'Загрузка...' : 'Новый сигнал'}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {history.length > 0 && (
              <div className="mini-history">
                <span className="mh-title">Последние результаты</span>
                {history.map((item, index) => (
                  <div key={`${item.pair}-${item.time}-${index}`} className={`mh-item ${item.result}`} data-testid={`row-history-${index}`}>
                    <span>{item.pair}</span>
                    <span className="history-direction">{directionLabel(item.direction)}</span>
                    <span className="mh-res">{item.result === 'win' ? 'WIN' : 'LOSE'}</span>
                    <span className="mh-time">{item.time}</span>
                  </div>
                ))}
              </div>
            )}
          </main>
        </div>
      )}
    </>
  );
}
