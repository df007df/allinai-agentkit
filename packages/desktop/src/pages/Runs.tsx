import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, errorMessage } from '../api';
import { Btn, Card, Row, ToastBar, useToast } from '../components';
import {
  buildStateFilters,
  isPendingExecution,
  matchesStateFilter,
  stateLabel,
  type RunsView,
  type StateFilter,
} from '../types';

export default function Runs() {
  const [runs, setRuns] = useState<RunsView | null>(null);
  const [filter, setFilter] = useState<StateFilter>({ kind: 'active' });
  const [approving, setApproving] = useState<string | null>(null);
  const toast = useToast();

  const refresh = useCallback(() => {
    api.runsList().then(setRuns).catch(() => setRuns(null));
  }, []);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const all = runs?.executions ?? [];
  // 筛选项跟着这批数据算，count 才有意义（空选项直接灰掉）。
  const options = useMemo(() => buildStateFilters(all), [all]);
  const executions = all.filter((exec) => matchesStateFilter(exec, filter));
  const activeKey = options.find((option) => {
    if (filter.kind === 'all') return option.filter.kind === 'all';
    if (filter.kind === 'active') return option.filter.kind === 'active';
    return option.filter.kind === 'state' && option.filter.state === filter.state;
  })?.key;

  const approve = (executionId: string) => {
    setApproving(executionId);
    api
      .controlApprove(executionId)
      .then(() => toast.show(`已批准 ${executionId}`, 'ok'))
      .catch((error) => toast.show(errorMessage(error), 'err'))
      .finally(() => {
        setApproving(null);
        refresh();
      });
  };

  return (
    <div className="page">
      <ToastBar message={toast.message} onClose={toast.clear} />
      <h2>运行状态</h2>

      <Card
        title="当前执行"
        extra={
          <span className="muted">
            {runs?.control_alive ? '守护在线' : '守护离线（只显示本地 runs 目录）'}
          </span>
        }
      >
        <div className="filter-bar">
          {options.map((option) => (
            <button
              key={option.key}
              className={option.key === activeKey ? 'chip active' : 'chip'}
              // count 为 0 的选项禁用：点了必然空表，不如直接点不动。
              disabled={option.count === 0 && option.key !== activeKey}
              onClick={() => setFilter(option.filter)}
              title={`${option.label} · ${option.count} 条`}
            >
              {option.label}
              <span className="chip-count">{option.count}</span>
            </button>
          ))}
        </div>

        {executions.length === 0 ? (
          <div className="muted">该状态下暂无执行</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>executionId</th>
                <th>状态</th>
                <th>runtime</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {executions.map((exec) => {
                const id = String(exec.executionId ?? '');
                const pending = isPendingExecution(exec.state);
                return (
                  <tr key={id || exec.state}>
                    <td className="mono">{id || '—'}</td>
                    <td>
                      <span className={pending ? 'state warn' : 'state run'}>
                        {stateLabel(exec.state)}
                      </span>
                    </td>
                    <td>{exec.runtime ?? '—'}</td>
                    <td>
                      {pending ? (
                        <Btn disabled={approving === id} onClick={() => approve(id)}>
                          {approving === id ? '批准中…' : '批准'}
                        </Btn>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <p className="hint">
          状态筛选项来自 client 的 <code>CLIENT_EVENT_TYPES</code>：client 新增状态时这里自动多一项，
          桌面端不需要同步维护清单。「进行中」= 不在终态集合里，「等待审批」跨状态（卡审批闸门）。
          <br />
          「批准」对应 client 本地策略 requireRunApproval；审批经由控制面 approve 方法回传守护。
          运行中的工具审批由钩子桥直接处理，控制面 status 未暴露待决列表，桌面端暂不代答。
        </p>
      </Card>

      <Card title="历史会话（runs 目录，只读）" extra={<Btn onClick={refresh}>刷新</Btn>}>
        <Row label="daemon 状态" value={runs?.daemon_state ?? '—'} />
        {(runs?.runs ?? []).length === 0 ? (
          <div className="muted">runs 目录为空（尚无落盘会话）</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>id</th>
                <th>更新时间</th>
              </tr>
            </thead>
            <tbody>
              {(runs?.runs ?? []).map((entry) => (
                <tr key={entry.id}>
                  <td className="mono">{entry.id}</td>
                  <td>{entry.mtime ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
