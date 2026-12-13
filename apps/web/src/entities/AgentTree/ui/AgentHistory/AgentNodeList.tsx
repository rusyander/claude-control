import { useTranslation } from 'react-i18next';
import { formatDuration } from '@shared/lib/format-duration';
import { cn } from '@shared/lib/cn';
import { shortModel } from '../../model/agentTree';
import { modelPlaceholder, nodeDurationMs, nodeHeadline } from '../../model/coreAgents';
import type { CoreTreeNode } from '../../model/coreAgents.types';
import { NodeStatus } from './NodeStatus';
import type { AgentNodeListProps } from './AgentHistory.types';
import styles from './AgentHistory.module.scss';

/** Подпись строки там, где у узла нет модели: идёт без модели или кончился, не ответив. */
const PLACEHOLDER_LABEL = {
  pending: 'agentTree.history.modelPending',
  unknown: 'agentTree.history.modelUnknown',
} as const;

/**
 * Дерево узлов чата: сеансы, под ними субагенты и фоновые работы — вложенными списками. У строки
 * вид, модель, состояние словом и время; щелчок открывает узел справа.
 */
export function AgentNodeList({ roots, picked, onPick, now }: AgentNodeListProps) {
  const { t } = useTranslation();

  const renderEntry = (entry: CoreTreeNode, owner?: CoreTreeNode['node']) => {
    const { node } = entry;
    const kindLabel = t(`agentTree.kind.${node.kind}`);
    const isPicked = picked?.taskId === node.taskId && picked.nodeId === node.nodeId;
    const placeholder = modelPlaceholder(node);
    const model = placeholder
      ? t(PLACEHOLDER_LABEL[placeholder])
      : shortModel(node.model ?? undefined);
    const modelMark = node.model ?? placeholder ?? 'pending';
    return (
      <li key={`${node.taskId}:${node.nodeId}`}>
        <button
          type="button"
          className={cn(styles.row, isPicked && styles.rowPicked)}
          aria-current={isPicked ? 'true' : undefined}
          data-agent-row={node.nodeId}
          data-agent-kind={node.kind}
          onClick={() => onPick({ taskId: node.taskId, nodeId: node.nodeId })}
        >
          <span className={styles.rowHead}>
            <span className={styles.kind}>{kindLabel}</span>
            <span className={styles.rowTitle}>{nodeHeadline(node, kindLabel)}</span>
          </span>
          <span className={styles.rowMeta}>
            <NodeStatus node={node} owner={owner} />
            {model && (
              <span className={styles.model} data-agent-model={modelMark}>
                {model}
              </span>
            )}
            <span className={styles.muted}>{formatDuration(nodeDurationMs(node, now), t)}</span>
          </span>
        </button>
        {entry.children.length > 0 && (
          <ul className={styles.children}>
            {entry.children.map((child) => renderEntry(child, node))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <ul className={styles.tree} aria-label={t('agentTree.history.treeLabel')} data-agent-node-list>
      {roots.map((root) => renderEntry(root))}
    </ul>
  );
}
