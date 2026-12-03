import { MemorySaver, type CheckpointMetadata, type CheckpointTuple } from '@langchain/langgraph';
import type { RunnableConfig } from '@langchain/core/runnables';
import type { AgentMemory } from './agent-memory.js';

type Checkpoint = Parameters<MemorySaver['put']>[1];
type Writes = Parameters<MemorySaver['putWrites']>[1];
type ListOptions = Parameters<MemorySaver['list']>[1];

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'base64'));
const outerKey = (threadId: string, ns: string, checkpointId: string) => JSON.stringify([threadId, ns, checkpointId]);

/**
 * LangGraph checkpoints in the agent's Relate store. The library's in-memory saver does the
 * bookkeeping; every checkpoint and write is also saved to Relate, and a thread is read back on first use.
 */
export class RelateSaver extends MemorySaver {
  private readonly loaded = new Set<string>();

  constructor(private readonly memory: AgentMemory) {
    super();
  }

  override async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    await this.load(config.configurable?.thread_id as string | undefined);
    return super.getTuple(config);
  }

  override async *list(config: RunnableConfig, options?: ListOptions): AsyncGenerator<CheckpointTuple> {
    await this.load(config.configurable?.thread_id as string | undefined);
    yield* super.list(config, options);
  }

  override async put(config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata): Promise<RunnableConfig> {
    const saved = await super.put(config, checkpoint, metadata);
    const { thread_id: threadId, checkpoint_ns: ns, checkpoint_id: id } = saved.configurable as { thread_id: string; checkpoint_ns: string; checkpoint_id: string };
    const [stored, storedMetadata, parentId] = this.storage[threadId]![ns]![id]!;
    this.loaded.add(threadId);
    await this.memory.saveCheckpoint(threadId, { ns, id, parentId: parentId ?? null, checkpoint: b64(stored), metadata: b64(storedMetadata) });
    return saved;
  }

  override async putWrites(config: RunnableConfig, writes: Writes, taskId: string, taskPath?: string): Promise<void> {
    await super.putWrites(config, writes, taskId, taskPath);
    const threadId = config.configurable?.thread_id as string;
    const ns = (config.configurable?.checkpoint_ns as string | undefined) ?? '';
    const checkpointId = config.configurable?.checkpoint_id as string;
    // Saving all writes of this task again is harmless: each has a fixed key.
    const rows = Object.entries(this.writes[outerKey(threadId, ns, checkpointId)] ?? {})
      .filter(([, record]) => record[0] === taskId)
      .map(([key, [task, channel, value, path]]) => ({ ns, checkpointId, key, taskId: task, channel, value: b64(value), taskPath: path ?? '' }));
    await this.memory.saveWrites(threadId, rows);
  }

  override async deleteThread(threadId: string): Promise<void> {
    await super.deleteThread(threadId);
    this.loaded.delete(threadId);
    await this.memory.deleteThread(threadId);
  }

  /** Drops a finished run from this process's memory; it stays in the store. */
  release(threadId: string): void {
    void super.deleteThread(threadId);
    this.loaded.delete(threadId);
  }

  private async load(threadId: string | undefined): Promise<void> {
    if (!threadId || this.loaded.has(threadId)) return;
    this.loaded.add(threadId);
    const { checkpoints, writes } = await this.memory.loadThread(threadId);
    for (const row of checkpoints) {
      const byNs = (this.storage[threadId] ??= Object.create(null) as (typeof this.storage)[string]);
      const byId = (byNs[row.ns] ??= Object.create(null) as (typeof byNs)[string]);
      byId[row.id] = [bytes(row.checkpoint), bytes(row.metadata), row.parentId ?? undefined];
    }
    for (const row of writes) {
      const key = outerKey(threadId, row.ns, row.checkpointId);
      const inner = (this.writes[key] ??= Object.create(null) as (typeof this.writes)[string]);
      inner[row.key] = [row.taskId, row.channel, bytes(row.value), row.taskPath];
    }
  }
}
