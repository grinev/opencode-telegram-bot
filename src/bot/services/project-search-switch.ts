import type { InteractionManager } from "../../app/managers/interaction-manager.js";

const pendingSwitches = new WeakMap<InteractionManager, Promise<void>>();

export function getPendingProjectSearchSwitch(interactions: InteractionManager) {
  return pendingSwitches.get(interactions);
}

/** Once a search commits, keep later Telegram input behind its state and keyboard updates. */
export async function commitProjectSearchSwitch(
  interactions: InteractionManager,
  commit: () => Promise<void>,
): Promise<void> {
  let release!: () => void;
  pendingSwitches.set(interactions, new Promise<void>((resolve) => { release = resolve; }));
  try {
    await commit();
  } finally {
    pendingSwitches.delete(interactions);
    release();
  }
}
