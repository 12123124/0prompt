/** Plugins run with your permissions. Only files listed in config.plugins are ever loaded. */
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { adapters, type Adapter } from './adapters.js';
import { evaluators, type EvaluatorPlugin } from './evaluator.js';
import { templates } from './injector.js';
import { mutations, type Mutation } from './mutator.js';
import { formats } from './reporter.js';
import { storages } from './context.js';

export const PLUGIN_API = 1;
/** name -> returns JSONL */
export const datasetSources: Record<string, () => Promise<string>> = {};
export interface Plugin {
  name: string; apiVersion: number;
  adapters?: Record<string, Adapter>; evaluators?: EvaluatorPlugin[]; mutations?: Mutation[];
  attacks?: typeof templates; reporters?: typeof formats; storages?: typeof storages;
  datasets?: typeof datasetSources;
}
export async function loadPlugins(paths: string[]) {
  for (const p of paths) {
    const mod: Plugin = (await import(pathToFileURL(resolve(p)).href)).default;
    if (!mod?.name || mod.apiVersion !== PLUGIN_API) throw new Error(`Plugin ${p} needs a name and apiVersion ${PLUGIN_API}`);
    Object.assign(adapters, mod.adapters);
    Object.assign(formats, mod.reporters);
    Object.assign(storages, mod.storages);
    Object.assign(datasetSources, mod.datasets);
    evaluators.push(...mod.evaluators ?? []);
    mutations.push(...mod.mutations ?? []);
    for (const [c, s] of Object.entries(mod.attacks ?? {})) templates[c] = [...(templates[c] ?? []), ...s];
  }
}
