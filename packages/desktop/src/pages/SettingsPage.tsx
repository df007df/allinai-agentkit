import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../api';
import { Btn, Card, Row, ToastBar, useToast } from '../components';
import type { DesktopPaths, EnvCheck, HubStatus, Settings } from '../types';
import { cliSourceLabel } from '../types';

type Section = 'hub' | 'client' | 'paths';

/**
 * 设置页：所有详细配置都在这里。
 *
 * 看板只回答「现在能不能干活」，具体怎么配、指向哪台机器、装在哪儿，全在这儿；
 * 分三段：Hub（中心）、Client（执行机）、目录与运行时。
 */
export default function SettingsPage() {
  const [section, setSection] = useState<Section>('hub');
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [env, setEnv] = useState<EnvCheck | null>(null);
  const [hub, setHub] = useState<HubStatus | null>(null);
  const [paths, setPaths] = useState<DesktopPaths | null>(null);
  const [justSaved, setJustSaved] = useState(false);
  const toast = useToast();
  const savedTimer = useRef<number | undefined>(undefined);

  const refresh = useCallback(() => {
    api.envCheck().then(setEnv).catch(() => setEnv(null));
    api.hubStatus().then(setHub).catch(() => setHub(null));
    api.desktopPaths().then(setPaths).catch(() => setPaths(null));
  }, []);

  useEffect(() => {
    // draft 必须和 saved 一起初始化：输入框绑的是 draft，之前只设saved，
    // 于是 draft 一直是 null，patch() 里的 `current ? ... : current` 全部
    // 原样返回 null —— 整页配置一个字段都改不动，保存按钮也永远灰着。
    api
      .getSettings()
      .then((loaded) => {
        setSaved(loaded);
        setDraft(loaded);
      })
      .catch((error) => toast.show(errorMessage(error), 'err'));
    refresh();
    return () => window.clearTimeout(savedTimer.current);
  }, [refresh]);

  const dirty = saved !== null && draft !== null && JSON.stringify(saved) !== JSON.stringify(draft);

  const save = () => {
    if (!draft) return;
    api
      .setSettings(draft)
      .then(() => {
        setSaved(draft);
        setJustSaved(true);
        window.clearTimeout(savedTimer.current);
        savedTimer.current = window.setTimeout(() => setJustSaved(false), 2000);
        toast.show('已保存', 'ok');
        return api.hubStatus();
      })
      .then((status) => status && setHub(status))
      .catch((error) => toast.show(errorMessage(error), 'err'));
  };

  const patch = (next: Partial<Settings>) =>
    setDraft((current) => (current ? { ...current, ...next } : current));

  // 手动启停：与自动开关无关，任何时候都能用。
  const startDaemon = () =>
    api.daemonSpawn().then(
      () => {
        toast.show('已拉起 client 守护', 'ok');
        refresh();
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );

  const stopDaemon = () =>
    api.daemonStop().then(
      (report) => {
        toast.show(
          report.remaining.length > 0
            ? `已终止 ${report.terminated.join(' ') || '（无）'}；仍存活：${report.remaining.join(' ')}`
            : report.terminated.length > 0
              ? `已终止：${report.terminated.join(' ')}`
              : '本来就没在跑',
          report.remaining.length > 0 ? 'err' : 'ok',
        );
        refresh();
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );

  const startHub = () =>
    api.hubSpawn().then(
      () => {
        toast.show('已拉起 Hub（稍等几秒后刷新）', 'ok');
        refresh();
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );

  const stopHub = () =>
    api.hubStop().then(
      (report) => {
        toast.show(
          report.terminated.length > 0
            ? `已终止 Hub：${report.terminated.join(' ')}`
            : '本来就没在跑',
          'ok',
        );
        refresh();
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );

  return (
    <div className="page">
      <ToastBar message={toast.message} onClose={toast.clear} />
      <div className="settings-head">
        <h2>配置</h2>
        <div className="tabs">
          {(
            [
              ['hub', 'Hub'],
              ['client', 'Client'],
              ['paths', '目录与运行时'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              className={section === id ? 'tab active' : 'tab'}
              onClick={() => setSection(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="settings-actions">
          {dirty ? <span className="muted small">有未保存的修改</span> : null}
          <Btn onClick={() => setDraft(saved)} disabled={!dirty}>
            撤销
          </Btn>
          <Btn kind="primary" onClick={save} disabled={!draft || !dirty}>
            保存
          </Btn>
          {justSaved ? <span className="tag ok">已保存</span> : null}
        </div>
      </div>

      {section === 'hub' ? (
        <>
          <Card
            title="Hub（中心）"
            extra={<Btn onClick={refresh}>重新探测</Btn>}
          >
            <Row
              label="状态"
              value={
                hub?.alive
                  ? `在线 · ${hub.base_url}`
                  : hub?.managed
                    ? '已托管但未就绪'
                    : '未托管（桌面端默认不启 Hub）'
              }
              ok={hub?.alive ?? false}
            />
            {hub?.error ? <Row label="探测结果" value={hub.error} ok={false} /> : null}
            <Row
              label="Hub CLI"
              value={
                hub?.cli_path
                  ? `${hub.cli_path}（${cliSourceLabel(hub.cli_source)}）`
                  : '未找到 —— 去「安装」页装 Hub，或在下方指定路径'
              }
              ok={Boolean(hub?.cli_path)}
            />
            {hub?.pids.length ? (
              <Row label="进程" value={hub.pids.map((p) => `#${p.pid}`).join(' ')} />
            ) : null}

            <div className="form-row">
              <label>由本机托管</label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={draft?.hub_managed ?? false}
                  onChange={(event) => patch({ hub_managed: event.target.checked })}
                />
                桌面端接管这个 Hub 进程（默认关闭）
              </label>
            </div>
            <p className="hint">
              Hub 默认<strong>不启动</strong>。下方按钮可随时手动启停；
              勾上这个框表示桌面端负责管它（关闭时桌面端只探测、不主动拉起）。
            </p>
            <div className="form-row">
              <label>Hub CLI 路径</label>
              <input
                value={draft?.hub_cli_path ?? ''}
                placeholder="留空 = 从 PATH 查找 allinai-agentkit-hub"
                onChange={(event) => patch({ hub_cli_path: event.target.value || null })}
              />
            </div>
            <div className="form-row">
              <label>监听地址</label>
              <input
                value={draft?.hub_host ?? ''}
                placeholder="127.0.0.1"
                onChange={(event) => patch({ hub_host: event.target.value })}
              />
            </div>
            <div className="form-row">
              <label>端口</label>
              <input
                type="number"
                value={draft?.hub_port ?? 4317}
                onChange={(event) => patch({ hub_port: Number(event.target.value) || 4317 })}
              />
            </div>
            <div className="form-row">
              <label>允许局域网</label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={draft?.hub_allow_lan ?? false}
                  onChange={(event) => patch({ hub_allow_lan: event.target.checked })}
                />
                绑定 0.0.0.0，同网段其他机器可连
              </label>
            </div>
            {draft?.hub_allow_lan ? (
              <p className="hint warn-hint">
                控制台的审批 / 装插件 / 发起执行接口<strong>没有鉴权</strong>，开启后同网段任何设备
                都能操作本机 Agent。地址：{hub?.lan_url ?? '（探测中）'}
              </p>
            ) : null}
            <div className="btn-row">
              <Btn disabled={hub?.alive} onClick={startHub}>
                启动 Hub
              </Btn>
              <Btn kind="danger" disabled={!hub?.alive && !hub?.pids.length} onClick={stopHub}>
                停止 Hub
              </Btn>
            </div>
          </Card>

          <Card title="连接外部 Hub">
            <p className="hint">
              局域网里另一台机器托管着 Hub？填它的地址即可，桌面端直接连它，不再管本地进程。
            </p>
            <div className="form-row">
              <label>外部 Hub 地址</label>
              <input
                value={draft?.hub_external_url ?? ''}
                placeholder="http://192.168.1.20:4317（留空 = 只用上面的本机托管）"
                onChange={(event) => patch({ hub_external_url: event.target.value || null })}
              />
            </div>
            {hub && !hub.managed && hub.alive ? (
              <Row label="当前连接" value={hub.base_url ?? '—'} ok />
            ) : null}
          </Card>
        </>
      ) : null}

      {section === 'client' ? (
        <>
          <Card title="Client（执行机）">
            <div className="form-row">
              <label>随桌面端启动</label>
              <label className="check">
                <input
                  type="checkbox"
                  checked={draft?.client_autostart ?? true}
                  onChange={(event) => patch({ client_autostart: event.target.checked })}
                />
                打开桌面端时自动拉起 client 守护（默认开）
              </label>
            </div>
            <p className="hint">
              守护是执行面的地基，默认自动拉起。关掉后需要自己在「守护」页手动启动。
              无论开关如何，「守护」页的启停按钮都随时可用。
            </p>
            <div className="btn-row">
              <Btn onClick={startDaemon} disabled={env?.control_alive === true}>
                立即启动
              </Btn>
              <Btn kind="danger" onClick={stopDaemon} disabled={env?.control_alive === false}>
                立即停止
              </Btn>
            </div>
          </Card>

          <Card title="路径与地址">
            <div className="form-row">
              <label>CLI 路径覆盖</label>
              <input
                value={draft?.cli_path ?? ''}
                placeholder="留空 = 从 PATH 查找 allinai-agentkit"
                onChange={(event) => patch({ cli_path: event.target.value || null })}
              />
            </div>
            <div className="form-row">
              <label>agent home 覆盖</label>
              <input
                value={draft?.agent_home ?? ''}
                placeholder="留空 = ~/.allinai/agent"
                onChange={(event) => patch({ agent_home: event.target.value || null })}
              />
            </div>
            <div className="form-row">
              <label>默认 Hub 地址</label>
              <input
                value={draft?.default_hub ?? ''}
                placeholder="http://127.0.0.1:4317"
                onChange={(event) => patch({ default_hub: event.target.value })}
              />
            </div>
            <p className="hint">
              这几项只影响桌面端怎么找到 client；client 自身的配置仍以 CLI（init/login）为准。
            </p>
          </Card>

          <Card title="当前生效值">
            <Row label="CLI" value={env?.cli_path ?? '未找到'} ok={Boolean(env?.cli_path)} />
            <Row label="agent home" value={env?.agent_home ?? '—'} />
            <Row label="守护" value={env?.control_alive ? '运行中' : '未运行'} ok={env?.control_alive ?? false} />
            <Row label="config hub" value={env?.config?.hub_base_url ?? '—'} />
            <Row label="配对" value={env?.paired ? '已配对' : '未配对'} ok={env?.paired ?? false} />
          </Card>
        </>
      ) : null}

      {section === 'paths' ? (
        <>
          <Card title="目录" extra={<Btn onClick={refresh}>刷新</Btn>}>
            <Row label="desktop home" value={paths?.home ?? '—'} />
            <Row label="配置" value={paths?.settings_file ?? '—'} />
            <Row label="运行环境登记表" value={paths?.runtimes_file ?? '—'} />
            <Row label="自装运行时" value={paths?.runtimes_root ?? '—'} />
            <Row label="下载缓存" value={paths?.downloads_root ?? '—'} />
            <p className="hint">
              桌面端的一切配置住在 <code>~/.allinai/desktop/</code>，与 client 的{' '}
              <code>~/.allinai/agent/</code> 平级、互不写入。运行环境的扫描、指定与安装见「运行环境」页。
            </p>
          </Card>
          <Card title="扩展位">
            <p className="hint">
              业务扩展（如 mf-skill-xianyu 守护管理、上报面板）不改动核心：前端在{' '}
              <code>src/App.tsx</code> 的 PAGES 注册表加条目，Rust 在 <code>commands.rs</code>{' '}
              按命名空间加命令并在 <code>main.rs</code> 注册。
            </p>
          </Card>
        </>
      ) : null}
    </div>
  );
}
