let updating = false;

export function isUpgradeRunning(): boolean {
  return updating;
}

export function setUpgradeRunning(running: boolean): void {
  updating = running;
}
