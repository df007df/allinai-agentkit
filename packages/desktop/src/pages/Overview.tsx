import { useCallback, useEffect, useState } from 'react';
import { api, errorMessage } from '../api';
import { Btn, ToastBar, useToast } from '../components';
import {
  isActiveExecution,
  HUB_WS_PATH,
  type EnvCheck,
  type HubStatus,
  type RunsView,
  type StopReport,
} from '../types';

/**
 * 默认首页：一张精简看板。
 *
 * 只回答四个问题——Hub 在不在、守护在不在、配对没有、现在有没有任务在跑；
 * 加上四个最常用的动作。详细配置全部去「设置」，详细视图去「控制台 / 守护 / 运行环境」。
 *
 * 默认行为：client 守护随桌面端自动启动，Hub 默认不启动（要手动开）。
 */
export default function Overview() {
  const [env, setEnv] = useState<EnvCheck | null>(null);
  const [runs, setRuns] = useState<RunsView | null>(null);
  const [hub, setHub] = useState<HubStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const refresh = useCallback(() => {
    api.envCheck().then(setEnv).catch(() => setEnv(null));
    api.runsList().then(setRuns).catch(() => setRuns(null));
    api.hubStatus().then(setHub).catch(() => setHub(null));
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 3000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  /** 启停后立刻再刷一次：状态是轮询来的，不主动刷会慢半拍。 */
  const act = (action: () => Promise<unknown>, done: (value: unknown) => string) => {
    setBusy(true);
    Promise.resolve(action())
      .then((value) => toast.show(done(value), 'ok'))
      .catch((error) => toast.show(errorMessage(error), 'err'))
      .finally(() => {
        setBusy(false);
        refresh();
      });
  };

  const active = (runs?.executions ?? []).filter((exec) => isActiveExecution(exec.state));
  const paired = env?.paired ?? false;
  const daemonAlive = runs?.control_alive ?? false;
  const cliOk = Boolean(env?.cli_path);
  const clients = runs?.plugins?.length ?? 0;

  return (
    <div className="page">
      <ToastBar message={toast.message} onClose={toast.clear} />
      <div className="board">
        <Tile
          label="Hub"
          state={hub?.alive ? 'ok' : hub?.managed ? 'warn' : 'off'}
          value={hub?.alive ? (hub.lan_url ?? hub.base_url ?? '在线') : hub?.managed ? '托管中但未就绪' : '未启动'}
          hint={
            hub?.alive
              ? hub.managed
                ? `本机托管 · ${hub.pids.length} 个进程`
                : '外部 Hub'
              : '默认不启动，需要时手动开'
          }
          action={{ label: '控制台', hash: 'console' }}
        />
        <Tile
          label="Client 守护"
          state={daemonAlive ? 'ok' : 'off'}
          value={daemonAlive ? `运行中 · ${runs?.daemon_state ?? ''}` : '未运行'}
          hint={daemonAlive ? '控制面可连通' : '默认自动启动，也可手动拉起'}
          action={{ label: '守护', hash: 'daemon' }}
        />
        <Tile
          label="配对"
          state={paired ? 'ok' : 'warn'}
          value={paired ? '已配对' : '未配对'}
          hint={paired ? `Hub ${env?.config?.hub_base_url ?? ''}` : '先在安装页 login'}
          action={{ label: '安装', hash: 'install' }}
        />
        <Tile
          label="执行中"
          state={active.length > 0 ? 'ok' : 'off'}
          value={`${active.length} 个`}
          hint={active.length > 0 ? active.map((e) => e.state).join('、') : '当前空闲'}
          action={{ label: '控制台', hash: 'console' }}
        />
      </div>

      <div className="board-actions">
        {daemonAlive ? (
          <Btn
            kind="danger"
            disabled={busy}
            onClick={() =>
              act(
                () => api.daemonStop(),
                (value) => {
                  const report = value as StopReport;
                  return report.terminated.length > 0
                    ? `已停止守护：${report.terminated.join(' ')}`
                    : '本来就没在跑';
                },
              )
            }
          >
            停止 client
          </Btn>
        ) : (
          <Btn
            kind="primary"
            disabled={busy || !cliOk}
            onClick={() => act(() => api.daemonSpawn(), () => '已拉起 client 守护')}
          >
            启动 client
          </Btn>
        )}
        {hub?.alive ? (
          <Btn
            disabled={busy}
            onClick={() =>
              act(
                () => api.hubStop(),
                (value) => {
                  const report = value as StopReport;
                  return report.terminated.length > 0
                    ? `已停止 Hub：${report.terminated.join(' ')}`
                    : '本来就没在跑';
                },
              )
            }
          >
            停止 Hub
          </Btn>
        ) : (
          <Btn
            disabled={busy}
            onClick={() => act(() => api.hubSpawn(), () => '已拉起 Hub（稍等几秒后刷新）')}
          >
            启动 Hub
          </Btn>
        )}
        <Btn
          disabled={!daemonAlive || busy}
          onClick={() => act(() => api.controlSync(), () => '已请求守护 flush 上报')}
        >
          触发 sync
        </Btn>
        <Btn disabled={!hub?.alive || !hub.base_url} onClick={() => (window.location.hash = 'console')}>
          打开控制台
        </Btn>
        <Btn
          disabled={!hub?.alive || !hub.base_url}
          onClick={() =>
            api.openExternal(hub?.base_url ?? 'http://127.0.0.1:4317').catch((error) =>
              toast.show(errorMessage(error), 'err'),
            )
          }
        >
          浏览器打开
        </Btn>
        <Btn onClick={() => (window.location.hash = 'settings')}>配置</Btn>
      </div>

      <div className="board-note">
        <span>
          CLI：<code className="mono">{env?.cli_path ?? '未找到'}</code>
        </span>
        {hub?.alive && hub.base_url ? (
          <span>
            {/* 前缀来自 client 包的 HUB_PATH_PREFIX，Rust 的 ws_url 用同一个常量推导。
                排查「client 连不上」时这两行要能对上。 */}
            WS：<code className="mono">{hub.ws_url ?? `${hub.base_url.replace(/^http/, 'ws')}${HUB_WS_PATH}`}</code>
          </span>
        ) : null}
        <span>插件 {clients} 个</span>
        {env?.config?.name ? <span>机器名 {env.config.name}</span> : null}
        <span className={cliOk ? '' : 'warn-text'}>
          {cliOk ? '运行环境就绪' : 'CLI 未安装，去「安装」页处理'}
        </span>
      </div>
    </div>
  );
}

type TileState = 'ok' | 'warn' | 'off';

function Tile({
  label,
  state,
  value,
  hint,
  action,
}: {
  label: string;
  state: TileState;
  value: string;
  hint: string;
  action: { label: string; hash: string };
}) {
  return (
    <section className={`tile tile-${state}`}>
      <div className="tile-label">{label}</div>
      <div className="tile-value">{value}</div>
      <div className="tile-hint">{hint}</div>
      <button className="tile-action" onClick={() => (window.location.hash = action.hash)}>
        {action.label}
      </button>
    </section>
  );
}
