import { useEffect, useState } from 'react';
import Overview from './pages/Overview';
import Console from './pages/Console';
import Daemon from './pages/Daemon';
import Runtimes from './pages/Runtimes';
import SettingsPage from './pages/SettingsPage';
import { api } from './api';
import Install from './pages/Install';
import Runs from './pages/Runs';
import type { EnvCheck, HubStatus } from './types';

/**
 * 页面注册表：新增页面 = 加一个条目（扩展位，如后续 mf-skill-xianyu 守护管理页）。
 *
 * 默认落在「看板」：只回答现在能不能干活。详细的 client 状态、运行环境安装、
 * Hub 配置分别进二级页和设置页；控制台直接复用 hub 包的 console-ui。
 */
const PAGES = [
  { id: 'overview', title: '看板', Component: Overview },
  { id: 'console', title: '控制台', Component: Console },
  { id: 'daemon', title: '守护', Component: Daemon },
  { id: 'runtimes', title: '运行环境', Component: Runtimes },
  { id: 'install', title: '安装', Component: Install },
  { id: 'runs', title: '运行状态', Component: Runs },
  { id: 'settings', title: '配置', Component: SettingsPage },
] as const;

function readPage(): string {
  const hash = window.location.hash.replace('#', '');
  return PAGES.some((entry) => entry.id === hash) ? hash : 'overview';
}

export default function App() {
  const [page, setPage] = useState<string>(readPage);
  const [env, setEnv] = useState<EnvCheck | null>(null);
  const [hub, setHub] = useState<HubStatus | null>(null);

  // 侧栏只放两个指示灯：守护控制面、Hub。其它细节留给看板。
  useEffect(() => {
    let alive = true;
    const refresh = () => {
      api
        .envCheck()
        .then((check) => alive && setEnv(check))
        .catch(() => {});
      api
        .hubStatus()
        .then((status) => alive && setHub(status))
        .catch(() => {});
    };
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  // 地址栏 hash 是唯一的路由真源：前进/后退、以及任何手工改 hash 都要跟上。
  useEffect(() => {
    const onHashChange = () => setPage(readPage());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const current = PAGES.find((entry) => entry.id === page) ?? PAGES[0];
  const Current = current.Component;

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-name">AgentKit 桌面</div>
          <div className="brand-sub">client companion</div>
        </div>
        <nav>
          {PAGES.map((entry) => (
            <button
              key={entry.id}
              className={entry.id === page ? 'nav-item active' : 'nav-item'}
              onClick={() => {
                window.location.hash = entry.id;
              }}
            >
              {entry.title}
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <span className="lamp-row">
            <StatusDot on={hub?.alive ?? false} />
            <span>Hub</span>
          </span>
          <span className="lamp-row">
            <StatusDot on={env?.control_alive ?? false} />
            <span>守护</span>
          </span>
        </div>
      </aside>
      <main className="content">
        <div className="content-inner">
          <Current />
        </div>
      </main>
    </div>
  );
}

export function StatusDot({ on }: { on: boolean }) {
  return <span className={on ? 'dot on' : 'dot off'} aria-hidden />;
}
