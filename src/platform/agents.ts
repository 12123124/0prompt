import type { Storage } from '../storage/index.js';
import { id, now } from '../util.js';
import type { AgentProfile } from './types.js';

export class AgentRegistry {
  constructor(private readonly store: Storage) {}

  async register(input: { id: string; name?: string; capabilities: string[]; permissions?: string[]; maxConcurrency?: number }) {
    const agentId = input.id.trim();
    if (!agentId) throw new Error('Agent ID is required.');
    const capabilities = [...new Set(input.capabilities.map(x => x.trim()).filter(Boolean))];
    if (!capabilities.length) throw new Error('At least one capability must be declared.');
    const maxConcurrency = input.maxConcurrency ?? 1;
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 16) throw new Error('Agent maxConcurrency must be an integer from 1 to 16.');
    const permissions = [...new Set((input.permissions ?? ['discovery']).map(x => x.trim()).filter(Boolean))];
    if (!permissions.length) throw new Error('At least one permission must be declared.');
    const prior = await this.store.get<AgentProfile>('agent-profile', agentId);
    const agent: AgentProfile = {
      id: agentId, name: input.name ?? agentId, capabilities, permissions,
      status: 'healthy', maxConcurrency, activeTasks: prior?.activeTasks ?? 0,
      registeredAt: prior?.registeredAt ?? now(), lastSeenAt: now(),
    };
    await this.store.put('agent-profile', agent.id, agent, 'registry', agent.lastSeenAt);
    return agent;
  }

  async heartbeat(agentId: string, status: AgentProfile['status'] = 'healthy') {
    const agent = await this.store.get<AgentProfile>('agent-profile', agentId);
    if (!agent) throw new Error(`Agent "${agentId}" is not registered.`);
    agent.status = status; agent.lastSeenAt = now();
    await this.store.put('agent-profile', agent.id, agent, 'registry', agent.lastSeenAt);
    return agent;
  }

  async get(agentId: string) {
    const agent = await this.store.get<AgentProfile>('agent-profile', agentId);
    if (!agent) throw new Error(`Agent "${agentId}" is not registered.`);
    return agent;
  }

  async list() { return this.store.list<AgentProfile>('agent-profile', 'registry'); }
}
