import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage, onRuntimeDone, onRuntimeLog } from '../api';
import { Btn, Card, Row, ToastBar, useToast } from '../components';
import type {
  DesktopPaths,
  RuntimeCatalog,
  RuntimeEntry,
  RuntimeKind,
  RuntimeProbe,
} from '../types';

const KINDS: Array<{ id: RuntimeKind; label: string }> = [
  { id: 'node', label: 'Node.js' },
  { id: 'python', label: 'Python' },
];

const SOURCE_LABEL: Record<string, string> = {
  found: '本机扫描',
  managed: '桌面端安装',
  custom: '手动指定',
};

export default function Runtimes() {
  const [catalog, setCatalog] = useState<RuntimeCatalog | null>(null);
  const [paths, setPaths] = useState<DesktopPaths | null>(null);
  const [scanned, setScanned] = useState<Record<string, RuntimeEntry[]>>({});
  const [available, setAvailable] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({ node: '', python: '' });
  const [probe, setProbe] = useState<Record<string, RuntimeProbe | null>>({});
  const [installing, setInstalling] = useState<string | null>(null);
  const [lines, setLines] = useState<string[]>([]);
  const boxRef = useRef<HTMLDivElement>(null);
  const toast = useToast();

  const refresh = useCallback(() => {
    api.runtimeCatalog().then(setCatalog).catch((error) => toast.show(errorMessage(error), 'err'));
  }, []);

  useEffect(() => {
    refresh();
    api.desktopPaths().then(setPaths).catch(() => setPaths(null));
  }, [refresh]);

  // 安装进度：runtime:log 逐行上屏，runtime:done 收尾。
  useEffect(() => {
    const unlistenLog = onRuntimeLog((event) => {
      setLines((prev) => [...prev.slice(-300), `[${event.kind} ${event.version}] ${event.line}`]);
    });
    const unlistenDone = onRuntimeDone((event) => {
      setLines((prev) => [
        ...prev.slice(-300),
        event.ok
          ? `[${event.kind} ${event.version}] — 安装完成 —`
          : `[${event.kind} ${event.version}] — 失败：${event.error ?? '未知原因'} —`,
      ]);
      setInstalling(null);
      if (event.ok) toast.show(`${event.kind} ${event.version} 安装完成`, 'ok');
      else toast.show(`${event.kind} ${event.version} 安装失败：${event.error ?? '未知原因'}`, 'err');
      refresh();
    });
    return () => {
      unlistenLog.then((fn) => fn());
      unlistenDone.then((fn) => fn());
    };
  }, [refresh]);

  useEffect(() => {
    boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight });
  }, [lines]);

  const scan = (kind: RuntimeKind) => {
    api.runtimeScan(kind).then(
      (entries) => {
        setScanned((prev) => ({ ...prev, [kind]: entries }));
        toast.show(
          entries.length > 0 ? `扫到 ${entries.length} 个 ${kind} 环境` : `没扫到 ${kind} 环境`,
          entries.length > 0 ? 'ok' : 'info',
        );
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  const loadAvailable = (kind: RuntimeKind) => {
    api.runtimeAvailable(kind).then(
      (versions) => {
        setAvailable((prev) => ({ ...prev, [kind]: versions }));
        if (versions.length === 0) toast.show(`没拿到 ${kind} 的可安装版本（可能是网络问题）`, 'err');
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  const probePath = (kind: RuntimeKind) => {
    const executable = custom[kind]?.trim();
    if (!executable) return;
    api.runtimeProbe(kind, executable).then(
      (result) => {
        setProbe((prev) => ({ ...prev, [kind]: result }));
        toast.show(
          result.valid ? `可用：${result.version ?? result.raw}` : `不可用：${result.error ?? '未知原因'}`,
          result.valid ? 'ok' : 'err',
        );
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  const register = (kind: RuntimeKind) => {
    const executable = custom[kind]?.trim();
    if (!executable) return;
    api.runtimeRegister(kind, executable).then(
      (next) => {
        setCatalog(next);
        setCustom((prev) => ({ ...prev, [kind]: '' }));
        setProbe((prev) => ({ ...prev, [kind]: null }));
        toast.show('已登记并设为当前环境', 'ok');
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  const activate = (kind: string, id: string) => {
    api.runtimeActivate(kind, id).then(
      (next) => setCatalog(next),
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  const remove = (entry: RuntimeEntry) => {
    api.runtimeRemove(entry.id).then(
      (next) => {
        setCatalog(next);
        toast.show(entry.source === 'managed' ? '已卸载并移除' : '已从登记表移除', 'ok');
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  const install = (kind: RuntimeKind, version: string) => {
    api.runtimeInstall(kind, version).then(
      (op) => {
        setInstalling(op);
        setLines((prev) => [...prev.slice(-300), `[${kind} ${version}] 开始安装（${op}）`]);
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  return (
    <div className="page">
      <ToastBar message={toast.message} onClose={toast.clear} />
      <h2>运行环境</h2>

      <Card title="用户目录" extra={<Btn onClick={() => api.desktopPaths().then(setPaths)}>刷新</Btn>}>
        <Row label="desktop home" value={paths?.home ?? '—'} />
        <Row label="配置" value={paths?.settings_file ?? '—'} />
        <Row label="登记表" value={paths?.runtimes_file ?? '—'} />
        <Row label="自装运行时" value={paths?.runtimes_root ?? '—'} />
        <Row label="下载缓存" value={paths?.downloads_root ?? '—'} />
        <p className="hint">
          桌面端的一切配置都住在 <code>~/.allinai/desktop/</code>，与 client 的{' '}
          <code>~/.allinai/agent/</code> 平级、互不写入。可用环境变量{' '}
          <code>ALLINAI_DESKTOP_HOME</code> 覆盖（留给开发/测试）。
        </p>
      </Card>

      {KINDS.map(({ id, label }) => {
        const entries = (catalog?.entries ?? []).filter((entry) => entry.kind === id);
        const activeId = catalog?.active?.[id] ?? null;
        return (
          <Card key={id} title={`${label} 环境`} extra={<span className="muted">{entries.length} 个已登记</span>}>
            {entries.length === 0 ? (
              <div className="muted">尚未登记，先「扫描本机」或手动指定路径</div>
            ) : (
              <table className="table">
                <thead>
                  <tr>
                    <th>环境</th>
                    <th>来源</th>
                    <th>路径</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {entries.map((entry) => (
                    <tr key={entry.id}>
                      <td>
                        <span className={entry.valid ? 'state run' : 'state warn'}>{entry.label}</span>
                        {entry.valid ? null : (
                          <div className="muted small">{entry.error ?? '不可用'}</div>
                        )}
                      </td>
                      <td className="muted">{SOURCE_LABEL[entry.source] ?? entry.source}</td>
                      <td className="mono small">{entry.executable}</td>
                      <td>
                        <div className="btn-row">
                          {entry.id === activeId ? (
                            <span className="tag ok">当前</span>
                          ) : (
                            <Btn disabled={!entry.valid} onClick={() => activate(id, entry.id)}>
                              选用
                            </Btn>
                          )}
                          <Btn onClick={() => remove(entry)}>移除</Btn>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}

            <div className="btn-row">
              <Btn onClick={() => scan(id)}>扫描本机</Btn>
              <Btn onClick={() => loadAvailable(id)}>查看可安装版本</Btn>
            </div>

            {(scanned[id] ?? []).length > 0 ? (
              <div className="found-list">
                <div className="muted small">本机扫到（点「登记」加入上表）：</div>
                {scanned[id].map((entry) => {
                  const known = (catalog?.entries ?? []).some((item) => item.id === entry.id);
                  return (
                    <div key={entry.id} className="found-item">
                      <span className="mono small">{entry.label}</span>
                      <span className="mono muted small">{entry.executable}</span>
                      {known ? (
                        <span className="muted small">已登记</span>
                      ) : (
                        <Btn
                          onClick={() =>
                            api.runtimeRegister(id, entry.executable).then(
                              (next) => {
                                setCatalog(next);
                                toast.show('已登记', 'ok');
                              },
                              (error) => toast.show(errorMessage(error), 'err'),
                            )
                          }
                        >
                          登记
                        </Btn>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : null}

            <div className="form-row">
              <label>手动指定路径</label>
              <input
                value={custom[id] ?? ''}
                placeholder={id === 'node' ? '/usr/local/bin/node' : '/usr/bin/python3'}
                onChange={(event) => setCustom((prev) => ({ ...prev, [id]: event.target.value }))}
              />
            </div>
            <div className="btn-row">
              <Btn disabled={!custom[id]?.trim()} onClick={() => probePath(id)}>
                校验
              </Btn>
              <Btn
                kind="primary"
                disabled={!custom[id]?.trim() || probe[id]?.valid !== true}
                onClick={() => register(id)}
              >
                登记并选用
              </Btn>
              {probe[id] ? (
                <span className={probe[id]?.valid ? 'tag ok' : 'tag bad'}>
                  {probe[id]?.valid ? `可用 ${probe[id]?.version ?? ''}` : '不可用'}
                </span>
              ) : null}
            </div>

            {(available[id] ?? []).length > 0 ? (
              <div className="found-list">
                <div className="muted small">
                  可安装版本（下载到 {paths?.downloads_root ?? 'downloads/'}，装进{' '}
                  {paths?.runtimes_root ?? 'runtimes/'}）：
                </div>
                <div className="btn-row">
                  {available[id].map((version) => (
                    <Btn key={version} disabled={installing !== null} onClick={() => install(id, version)}>
                      安装 {version}
                    </Btn>
                  ))}
                </div>
              </div>
            ) : null}
          </Card>
        );
      })}

      <Card
        title="安装进度"
        extra={
          installing ? (
            <Btn
              onClick={() =>
                api.runtimeCancel(installing).then(
                  () => toast.show('已请求取消', 'info'),
                  (error) => toast.show(errorMessage(error), 'err'),
                )
              }
            >
              取消
            </Btn>
          ) : (
            <span className="muted small">空闲</span>
          )
        }
      >
        <div className="console" ref={boxRef}>
          {lines.length === 0 ? <span className="console-empty">（尚无安装记录）</span> : null}
          {lines.map((line, index) => (
            <div key={index} className="cline">
              {line}
            </div>
          ))}
        </div>
        <p className="hint">
          Node 用 nodejs.org 官方发行包，Python 用 python-build-standalone；下载走系统自带的
          curl，解压走 tar（Windows 10+ 两者都自带）。装完会自动自检并设为当前环境。
        </p>
      </Card>
    </div>
  );
}
