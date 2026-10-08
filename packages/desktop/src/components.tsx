import { useCallback, useEffect, useRef, useState } from 'react';
import { onCliDone, onCliLog, onLogData } from './api';

export function Card({ title, children, extra }: { title: string; children: React.ReactNode; extra?: React.ReactNode }) {
  return (
    <section className="card">
      <header className="card-head">
        <h3>{title}</h3>
        {extra}
      </header>
      <div className="card-body">{children}</div>
    </section>
  );
}

export function Row({ label, value, ok }: { label: string; value: React.ReactNode; ok?: boolean | null }) {
  return (
    <div className="row">
      <span className="row-label">{label}</span>
      <span className="row-value">
        {ok === true ? <span className="tag ok">✓</span> : null}
        {ok === false ? <span className="tag bad">✗</span> : null}
        {value}
      </span>
    </div>
  );
}

export function Btn({
  children,
  onClick,
  disabled,
  kind,
}: {
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  kind?: 'primary' | 'danger';
}) {
  return (
    <button
      className={`btn ${kind === 'primary' ? 'primary' : ''} ${kind === 'danger' ? 'danger' : ''}`}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </button>
  );
}

export type ToastKind = 'info' | 'ok' | 'err';
export interface ToastMessage {
  text: string;
  kind: ToastKind;
}

/**
 * 页面提示条：自动消失、新消息覆盖旧计时器、卸载时清定时器。
 * 之前每个页面自己存 toast 字符串且不清理，提示会一直挂在页面上。
 */
export function useToast(ttl = 4000) {
  const [message, setMessage] = useState<ToastMessage | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const clear = useCallback(() => {
    window.clearTimeout(timer.current);
    setMessage(null);
  }, []);

  const show = useCallback(
    (text: string, kind: ToastKind = 'info') => {
      window.clearTimeout(timer.current);
      setMessage({ text, kind });
      timer.current = window.setTimeout(() => setMessage(null), ttl);
    },
    [ttl],
  );

  useEffect(() => () => window.clearTimeout(timer.current), []);
  return { message, show, clear };
}

export function ToastBar({ message, onClose }: { message: ToastMessage | null; onClose?: () => void }) {
  if (!message) return null;
  const className = message.kind === 'err' ? 'toast err' : message.kind === 'ok' ? 'toast ok' : 'toast';
  return (
    <div className={className} role="status">
      <span>{message.text}</span>
      {onClose ? (
        <button className="toast-close" onClick={onClose} aria-label="关闭提示">
          ×
        </button>
      ) : null}
    </div>
  );
}

/** CLI 流式控制台：订阅 cli:log / cli:done，一个 op 一份输出。running 由页面控制。 */
export function CliConsole({ op, running }: { op: string; running: boolean }) {
  const [lines, setLines] = useState<string[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const unlistenLog = onCliLog((event) => {
      if (event.op !== op) return;
      setLines((prev) => [...prev.slice(-400), `${event.stream === 'stderr' ? '! ' : ''}${event.line}`]);
    });
    const unlistenDone = onCliDone((event) => {
      if (event.op !== op) return;
      const tail = event.cancelled
        ? '— 已取消 —'
        : event.timedOut
          ? `— 超时终止（exitCode ${event.exitCode}）—`
          : `— 结束 exitCode ${event.exitCode} ${event.ok ? '成功' : '失败'} —`;
      setLines((prev) => [...prev.slice(-400), tail]);
    });
    return () => {
      unlistenLog.then((fn) => fn());
      unlistenDone.then((fn) => fn());
    };
  }, [op]);

  useEffect(() => {
    boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight });
  }, [lines]);

  return (
    <div className="console-wrap">
      <div className="console-head">
        {running ? <span className="console-badge">运行中</span> : <span className="muted small">{op}</span>}
        <button className="console-clear" onClick={() => setLines([])} disabled={lines.length === 0}>
          清空
        </button>
      </div>
      <div className="console" ref={boxRef}>
        {lines.length === 0 ? <span className="console-empty">（尚无输出）</span> : null}
        {lines.map((line, index) => (
          <div key={index} className={line.startsWith('! ') ? 'cline err' : 'cline'}>
            {line}
          </div>
        ))}
      </div>
    </div>
  );
}

/** 日志尾随视图：订阅 log:data（tag 过滤）。 */
export function TailConsole({ tag, active }: { tag: string; active: boolean }) {
  const [lines, setLines] = useState<string[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    const unlisten = onLogData((event) => {
      if (event.tag !== tag) return;
      setLines((prev) => [...prev.slice(-500), ...event.lines]);
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [tag, active]);

  useEffect(() => {
    setLines([]);
  }, [tag]);

  useEffect(() => {
    boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight });
  }, [lines]);

  return (
    <div className="console-wrap">
      <div className="console-head">
        <span className="muted small">{active ? '尾随中' : '已停止'}</span>
        <button className="console-clear" onClick={() => setLines([])} disabled={lines.length === 0}>
          清空
        </button>
      </div>
      <div className="console" ref={boxRef}>
        {lines.length === 0 ? <span className="console-empty">（等待日志…）</span> : null}
        {lines.map((line, index) => (
          <div key={index} className="cline">
            {line}
          </div>
        ))}
      </div>
    </div>
  );
}
