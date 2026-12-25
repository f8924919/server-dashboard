import type { ContainerItem } from "./api";

/**
 * 警告する unhealthy か。Docker は、止めたか一時停止したコンテナの health を必ず unhealthy にするので、
 * 稼働中のものだけを見る(docs/spec/screens.md)。
 */
export function isUnhealthy(
	c: Pick<ContainerItem, "state"> & { health?: ContainerItem["health"] },
): boolean {
	return c.state === "running" && c.health === "unhealthy";
}
