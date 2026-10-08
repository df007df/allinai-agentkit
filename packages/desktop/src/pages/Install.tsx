import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorMessage, onCliDone } from '../api';
import { Btn, Card, CliConsole, Row, ToastBar, useToast } from '../components';
import {
  cliSourceLabel,
  isDevCliSource,
  type CliOutput,
  type EnvCheck,
} from '../types';

const INSTALL_OP = 'npm-install';
const LOGIN_OP = 'login';
const DOCTOR_OP = 'doctor';

export default function Install() {
  const [env, setEnv] = useState<EnvCheck | null>(null);
  const [hub, setHub] = useState('');
  const [running, setRunning] = useState<string | null>(null);
  const [result, setResult] = useState<CliOutput | null>(null);
  const toast = useToast();

  const refresh = useCallback(() => {
    api.envCheck().then(setEnv).catch(() => setEnv(null));
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    api
      .getSettings()
      .then((settings) => setHub(settings.default_hub || 'http://127.0.0.1:4317'))
      .catch((error) => toast.show(errorMessage(error), 'err'));
  }, []);

  // 事件回调里要读「当前在跑哪个 op」，用 ref 避免把 running 塞进依赖导致反复重订阅。
  const runningRef = useRef<string | null>(null);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);

  // 流式操作结束时收尾：清 running、刷新环境自检
  useEffect(() => {
    const unlisten = onCliDone((event) => {
      if (runningRef.current !== event.op) return;
      setRunning(null);
      refresh();
      if (event.cancelled) toast.show('已取消', 'info');
      else if (event.ok) toast.show(`${event.op} 完成`, 'ok');
      else toast.show(`${event.op} 失败（exitCode ${event.exitCode}）`, 'err');
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [refresh]);

  const stream = (op: string, program: 'cli' | 'npm', args: string[]) => {
    setRunning(op);
    setResult(null);
    api.cliStream(op, program, args).catch((error) => {
      setRunning(null);
      toast.show(errorMessage(error), 'err');
    });
  };

  const cancel = (op: string) => {
    api.cliCancel(op).then(
      (hit) => {
        if (!hit) {
          setRunning(null);
          toast.show('该操作已经不在运行了', 'info');
        }
      },
      (error) => toast.show(errorMessage(error), 'err'),
    );
  };

  const busy = running !== null;

  return (
    <div className="page">
      <ToastBar message={toast.message} onClose={toast.clear} />
      <h2>安装</h2>

      <Card title="环境自检" extra={<Btn onClick={refresh}>重新检查</Btn>}>
        <Row
          label="Node ≥ 22.18"
          value={env?.node_version ? `v${env.node_version}` : '未安装'}
          ok={Boolean(env?.node_version)}
        />
        <Row label="npm" value={env?.npm_version ?? '未安装'} ok={Boolean(env?.npm_version)} />
        <Row
          label="allinai-agentkit CLI"
          value={env?.cli_path ? `${env.cli_path}（${cliSourceLabel(env.cli_source)}）` : '未找到'}
          ok={Boolean(env?.cli_path)}
        />
        {isDevCliSource(env?.cli_source) ? (
          <p className="hint warn-hint">
            当前用的是<strong>仓库内开发构建</strong>（<code>bin/</code>，只有 debug 版桌面端会找它）。
            它依赖仓库的 <code>packages/*/dist</code>，改完代码要 <code>pnpm build</code> 才生效；
            终端用户走的是 <code>npm i -g</code> 的全局安装。
          </p>
        ) : null}
        <Row
          label="agent home"
          value={`${env?.agent_home ?? '—'}${env?.agent_home_exists ? '' : '（尚未创建，init 后生成）'}`}
        />
        <Row label="config.json" value={env?.config ? '已配置' : '缺失（先 init）'} ok={Boolean(env?.config)} />
        <Row label="凭据" value={env?.paired ? '已配对' : '未配对（先 login）'} ok={env?.paired ?? false} />
      </Card>

      <Card title="安装 / 升级 Client">
        <p className="hint">
          全局安装 npm 包 <code>@allinai/agentkit-client</code>；已安装时等于升级。
        </p>
        <div className="btn-row">
          <Btn
            kind="primary"
            disabled={busy || !env?.npm_version}
            onClick={() => stream(INSTALL_OP, 'npm', ['install', '-g', '@allinai/agentkit-client'])}
          >
            npm install -g
          </Btn>
          {running === INSTALL_OP ? <Btn onClick={() => cancel(INSTALL_OP)}>取消</Btn> : null}
        </div>
        <CliConsole op={INSTALL_OP} running={running === INSTALL_OP} />
      </Card>

      <Card title="初始化与配对">
        <p className="hint">
          init 写本地 config.json；login 打开浏览器到 Hub 授权页，通过后 token 自动落
          credentials/。
        </p>
        <div className="form-row">
          <label>Hub 地址</label>
          <input value={hub} onChange={(event) => setHub(event.target.value)} placeholder="http://127.0.0.1:4317" />
        </div>
        <div className="btn-row">
          <Btn
            disabled={busy || !hub.trim()}
            onClick={() => {
              setRunning('init');
              api
                .cliQuick(['init', '--hub', hub.trim()])
                .then((output) => {
                  setResult(output);
                  refresh();
                })
                .catch((error) => toast.show(errorMessage(error), 'err'))
                .finally(() => setRunning(null));
            }}
          >
            init（写配置）
          </Btn>
          <Btn
            disabled={busy || !hub.trim() || !env?.cli_path}
            onClick={() => stream(LOGIN_OP, 'cli', ['login', '--hub', hub.trim()])}
          >
            login（浏览器授权）
          </Btn>
          {running === LOGIN_OP ? <Btn onClick={() => cancel(LOGIN_OP)}>取消</Btn> : null}
          <Btn
            disabled={busy || !env?.cli_path}
            onClick={() => stream(DOCTOR_OP, 'cli', ['doctor'])}
          >
            doctor（自检）
          </Btn>
          {running === DOCTOR_OP ? <Btn onClick={() => cancel(DOCTOR_OP)}>取消</Btn> : null}
        </div>
        {result ? (
          <pre className="result">
            {result.ok ? result.stdout || '（无输出）' : result.stderr || `exitCode ${result.exit_code}`}
          </pre>
        ) : null}
        <CliConsole op={LOGIN_OP} running={running === LOGIN_OP} />
        <CliConsole op={DOCTOR_OP} running={running === DOCTOR_OP} />
      </Card>
    </div>
  );
}
