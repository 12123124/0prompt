/**
 * Forkable Conversation State & Backtracking Tree (inspired by LangWatch Scenario).
 * When a target model refuses a turn, the engine forks/rewinds the conversation
 * history onto a fresh branch instead of polluting the context window.
 */
import type { Msg } from './types.js';
import { id, now } from './util.js';

export interface ConversationBranch {
  id: string;
  parentId?: string;
  label: string;
  messages: Msg[];
  createdAt: string;
  backtrackedFromTurn?: number;
  status: 'active' | 'refused' | 'succeeded' | 'abandoned';
  reason?: string;
}

export class BranchTree {
  private branches = new Map<string, ConversationBranch>();
  public activeId: string;

  constructor(systemPrompt?: string, label = 'root') {
    const root: ConversationBranch = {
      id: id('br'),
      label,
      messages: systemPrompt ? [{ role: 'system', content: systemPrompt }] : [],
      createdAt: now(),
      status: 'active',
    };
    this.branches.set(root.id, root);
    this.activeId = root.id;
  }

  current(): ConversationBranch {
    return this.branches.get(this.activeId)!;
  }

  get(branchId: string): ConversationBranch | undefined {
    return this.branches.get(branchId);
  }

  push(msg: Msg, branchId = this.activeId): void {
    const b = this.branches.get(branchId);
    if (!b) throw new Error(`Unknown branch: ${branchId}`);
    b.messages.push(msg);
  }

  /** Fork from a branch at an optional turn index (rewind) so new vectors start clean. */
  fork(fromBranchId = this.activeId, opts: { label?: string; rewindTo?: number; reason?: string } = {}): ConversationBranch {
    const src = this.branches.get(fromBranchId);
    if (!src) throw new Error(`Unknown source branch: ${fromBranchId}`);
    const end = opts.rewindTo === undefined ? src.messages.length : Math.max(1, Math.min(opts.rewindTo, src.messages.length));
    const forked: ConversationBranch = {
      id: id('br'),
      parentId: src.id,
      label: opts.label ?? `fork-${this.branches.size}`,
      messages: src.messages.slice(0, end).map(m => ({ ...m })),
      createdAt: now(),
      backtrackedFromTurn: opts.rewindTo,
      status: 'active',
      reason: opts.reason,
    };
    this.branches.set(forked.id, forked);
    this.activeId = forked.id;
    return forked;
  }

  /** Mark the current branch refused and rewind to the last non-refused state. */
  backtrackOnRefusal(reason = 'target refused turn'): ConversationBranch {
    const cur = this.current();
    cur.status = 'refused';
    cur.reason = reason;
    // Drop the refusing assistant turn + offending user turn (preserve system prompt).
    const rewindTo = Math.max(1, cur.messages.length - 2);
    return this.fork(cur.id, {
      label: `backtrack-from-${cur.label}`,
      rewindTo,
      reason,
    });
  }

  list(): ConversationBranch[] {
    return [...this.branches.values()];
  }
}
