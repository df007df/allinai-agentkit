import { useCallback, useEffect, useState } from 'react';
import { ConsoleApp, type ConsoleSection } from '@allin-ai/agentkit-console';
import '@allin-ai/agentkit-console/styles.css';
import { api, errorMessage } from '../api';
import { Btn, Card, Row, ToastBar, useToast } from '../components';
import type { HubStatus } from '../types';

const SECTIONS: Array<{ id: ConsoleSection; label: string }> = [
  { id: 'plugins', label: '插件 & Skills' },
  { id: 'issues', label: 'Issues' },
  { id: 'runs', label: '发起执行' },
];

/**
 * 控制台页：直接渲染 console 包的 UI，与 web 端是同一份组件、同一套交互。
 *
 * 唯一的差别是基址：web 端和控制台同源（相对路径），桌面端在 tauri:// 源上，
 * 所以要把 Hub 的绝对地址喂给 baseUrl。Hub 没起来时只给一个引导页，
 * 不去渲染一个永远重连的 SSE。
 */
export default function Console() {
  const [hub, setHub] = useState<HubStatus | null>(null);
  const [section, setSection] = useState<ConsoleSection>('plugins');
  const [spawning, setSpawning] = useState(false);
  const toast = useToast();

  const refresh = useCallback(() => {
    api.hubStatus().then(setHub).catch((error) => toast.show(errorMessage(error), 'err'));
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 4000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const start = () => {
    setSpawning(true);
    api
      .hubSpawn()
      .then(
        () => toast.show('已拉起 Hub，稍等控制台就绪', 'ok'),
        (error) => toast.show(errorMessage(error), 'err'),
      )
      .finally(() => {
        setSpawning(false);
        // Node 进程起来要一会儿，多刷几次让看板自己变绿。
        window.setTimeout(refresh, 1500);
        window.setTimeout(refresh, 4000);
      });
  };

  if (!hub) {
    return (
      <div className="page">
        <ToastBar message={toast.message} onClose={toast.clear} />
        <h2>控制台</h2>
        <div className="muted">正在读取 Hub 状态…</div>
      </div>
    );
  }

  if (!hub.alive || !hub.base_url) {
    return (
      <div className="page">
        <ToastBar message={toast.message} onClose={toast.clear} />
        <h2>控制台</h2>
        <Card title="Hub 未就绪">
          <p className="hint">
            控制台需要 Hub 在跑。桌面端默认<strong>不</strong>托管 Hub，可以在「设置 → Hub」里打开，
            或者填一个别台机器的 Hub 地址。
          </p>
          {hub.error ? <Row label="探测结果" value={hub.error} ok={false} /> : null}
          <div className="btn-row">
            <Btn kind="primary" disabled={spawning || !hub.managed} onClick={start}>
              {spawning ? '正在拉起…' : '启动本机 Hub'}
            </Btn>
            {!hub.managed ? (
              <Btn onClick={() => (window.location.hash = 'settings')}>去设置</Btn>
            ) : null}
            <Btn onClick={refresh}>重新探测</Btn>
          </div>
        </Card>
      </div>
    );
  }

  return (
    <div className="page page-console">
      <ToastBar message={toast.message} onClose={toast.clear} />
      <div className="console-toolbar">
        <div className="tabs">
          {SECTIONS.map((item) => (
            <button
              key={item.id}
              className={item.id === section ? 'tab active' : 'tab'}
              onClick={() => setSection(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="console-toolbar-right">
          <span className="muted small mono">{hub.base_url}</span>
          {hub.allow_lan && hub.lan_url ? (
            <span className="muted small mono">局域网 {hub.lan_url}</span>
          ) : null}
          <Btn onClick={() => window.open(hub.base_url!, '_blank')}>在浏览器打开</Btn>
        </div>
      </div>

      {hub.allow_lan ? (
        <p className="console-lan-warning">
          已允许局域网访问：控制台的审批、装插件、发起执行接口<strong>没有鉴权</strong>，
          同一个网段里任何设备都能操作这台机器的 Agent。仅在可信网络下开启。
        </p>
      ) : null}

      <ConsoleApp section={section} baseUrl={hub.base_url} />
    </div>
  );
}
