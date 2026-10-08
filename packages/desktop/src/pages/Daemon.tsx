import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage } from '../api';
import { Btn, Card, Row, TailConsole, ToastBar, useToast } from '../components';
import type { CliOutput, ProcInfo, StopReport } from '../types';

export default function Daemon() {
  const [alive, setAlive] = useState<boolean | null>(null);
  const [health, setHealth] = useState<unknown>(null);
  const [pids, setPids] = useState<ProcInfo[]>([]);
  const [logTag, setLogTag] = useState<'agent' | 'desktop'>('agent');
  const [logPath, setLogPath] = useState('');
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const refresh = useCallback(() => {
    api.controlHealth().then(
      (value) => {
        setAlive(true);
        setHealth(value);
      },
      () => {
        setAlive(false);
        setHealth(null);
      },
    );
    api.daemonPids().then(setPids).catch(() => setPids([]));
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  // 日志尾随跟随 tab
  useEffect(() => {
    api
      .logsTail(logTag, 'start')
      .then(setLogPath)
      .catch((error) => toast.show(errorMessage(error), 'err'));
    return () => {
      api.logsTail(logTag, 'stop').catch(() => {});
    };
  }, [logTag]);

  /**
   * action 可以返回自己的提示文案；没有就用兜底文案。
   * 之前兜底文案无条件覆盖，「停止」那份带 pid 的报告永远看不到。
   * CLI 输出会看 exit code：失败了就报 stderr，不再一律显示成功。
   */
  const withBusy = (action: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    Promise.resolve(action())
      .then((value) => {
        if (typeof value === 'string' && value) {
          toast.show(value, 'ok');
          return;
        }
        const output = value as Partial<CliOutput> | undefined;
        if (output && typeof output === 'object' && 'ok' in output && output.ok === false) {
          toast.show(
            output.stderr?.trim() || `命令失败（exitCode ${output.exit_code ?? '?'}）`,
            'err',
          );
          return;
        }
        toast.show(fallback, 'ok');
      })
      .catch((error) => toast.show(errorMessage(error), 'err'))
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const running = pids.length > 0;

  return (
    <div className="page">
      <ToastBar message={toast.message} onClose={toast.clear} />
      <h2>守护</h2>

      <Card
        title="状态"
        extra={
          <span className="muted">
            {alive === null ? '检测中…' : alive ? '控制面在线' : '控制面离线'}
          </span>
        }
      >
        <Row label="健康" value={alive ? JSON.stringify(health) : '未监听（守护未运行）'} ok={alive} />
        <Row
          label="匹配进程"
          value={pids.length > 0 ? pids.map((proc) => `#${proc.pid}`).join(' ') : '无'}
          ok={pids.length > 0 ? null : false}
        />
        {pids.map((proc) => (
          <div key={proc.pid} className="mono muted small">
            #{proc.pid} {proc.cmdline}
          </div>
        ))}
        <div className="btn-row">
          <Btn
            kind="primary"
            disabled={busy || alive === true || running}
            onClick={() => withBusy(() => api.daemonSpawn(), '已拉起守护（分离进程）')}
          >
            启动（分离进程）
          </Btn>
          <Btn
            kind="danger"
            // 进程没扫到但控制面在线时也要能停（macOS 上 cmdline 可能读不全）。
            disabled={busy || (!running && alive !== true)}
            onClick={() =>
              withBusy(async () => {
                const report: StopReport = await api.daemonStop();
                if (report.remaining.length > 0) {
                  return `已终止 ${report.terminated.join(' ') || '（无）'}；仍存活：${report.remaining.join(' ')}`;
                }
                return report.terminated.length > 0
                  ? `已终止：${report.terminated.join(' ')}`
                  : '本来就没在跑';
              }, '停止完成')
            }
          >
            停止（SIGTERM）
          </Btn>
          <Btn
            disabled={busy || !running}
            onClick={() => withBusy(() => api.cliQuick(['restart']), '服务重启已执行')}
          >
            服务重启（restart）
          </Btn>
        </div>
        <p className="hint">
          桌面端默认会自动拉起守护（可在「配置 → Client」关掉），这里随时可以手动启停。
          「启动」在控制面可连通或已有匹配进程时禁用：重复拉起会抢同一个 control.sock。
          「停止」走进程级 SIGTERM：client 控制面（v0.6.1）未暴露 stop 方法。
        </p>
      </Card>

      <Card title="用户服务（开机自启）">
        <p className="hint">
          mac = launchd、Linux = systemd 用户服务（client CLI 的 install）；
          Windows 暂不支持服务注册，用上方「启动」手动拉起，自启后续迭代。
        </p>
        <div className="btn-row">
          <Btn disabled={busy} onClick={() => withBusy(() => api.cliQuick(['install']), '服务安装已执行')}>
            安装服务
          </Btn>
          <Btn disabled={busy} onClick={() => withBusy(() => api.cliQuick(['uninstall']), '服务卸载已执行')}>
            卸载服务
          </Btn>
        </div>
      </Card>

      <Card
        title="日志"
        extra={
          <div className="tabs">
            <button
              className={logTag === 'agent' ? 'tab active' : 'tab'}
              onClick={() => setLogTag('agent')}
            >
              agent.log
            </button>
            <button
              className={logTag === 'desktop' ? 'tab active' : 'tab'}
              onClick={() => setLogTag('desktop')}
            >
              desktop-daemon.log
            </button>
          </div>
        }
      >
        {logPath ? <div className="muted small mono">{logPath}</div> : null}
        <TailConsole tag={logTag} active />
      </Card>
    </div>
  );
}
