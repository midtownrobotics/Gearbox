// SPDX-License-Identifier: AGPL-3.0-only
// Keeps the robot's network from taking the box's internet (docs/roadmap/pit-log-service.md).
// The robot's radio hands out a default route (its 10.TE.AM.1), which has no internet, and on a
// wired port it usually wins over the box's wifi. While the box has another way out, the
// downloader moves that route behind it: the same route with a much higher metric, so it's still
// there if it's the only one. Nothing is written to the box's network settings: the DHCP client
// may put the route back on renewing, and the next check moves it again. The agent may change
// routes (CAP_NET_ADMIN, in the installed unit); without `ip` or the permission it says so, as
// before, and the Fix message asks for it by hand.

/** A default route, as `ip -j route show default` lists it. */
export type DefaultRoute = {
  gateway?: string;
  dev: string;
  metric?: number;
  protocol?: string;
};

/** The metric the robot's route is moved to: behind any route a box normally has. */
export const BEHIND_METRIC = 50_000;

export type RoutePlan =
  /** Nothing to do: no robot route in front, or no other way out. */
  | { action: "none"; reason: "fine" | "only-route" }
  /** Add the robot's route at `metric`, then remove the one in front (`from`). */
  | { action: "move"; route: DefaultRoute; metric: number; behindExists: boolean };

const metricOf = (r: DefaultRoute) => r.metric ?? 0;

/**
 * What to do about the default routes: the robot's (through a robot interface, its gateway on
 * `network` "10.16.48") goes behind the best other one. Only when there's another one.
 */
export function planRoutes(
  routes: DefaultRoute[],
  network: string,
  robotInterfaces: string[],
): RoutePlan {
  const isRobot = (r: DefaultRoute) =>
    robotInterfaces.includes(r.dev) && (r.gateway ?? "").startsWith(`${network}.`);
  const others = routes.filter((r) => !isRobot(r));
  if (others.length === 0) return { action: "none", reason: "only-route" };
  const best = Math.min(...others.map(metricOf));
  const metric = Math.max(BEHIND_METRIC, Math.max(...others.map(metricOf)) + 1);
  const inFront = routes.filter(isRobot).find((r) => metricOf(r) <= best);
  if (!inFront) return { action: "none", reason: "fine" };
  const behindExists = routes.some(
    (r) =>
      isRobot(r) &&
      r.dev === inFront.dev &&
      r.gateway === inFront.gateway &&
      metricOf(r) === metric,
  );
  return { action: "move", route: inFront, metric, behindExists };
}

type Run = (args: string[]) => { ok: boolean; stdout: string; stderr: string };

const runIp: Run = (args) => {
  try {
    const res = Bun.spawnSync(["ip", ...args], { stdout: "pipe", stderr: "pipe" });
    return { ok: res.success, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
  } catch (err) {
    return { ok: false, stdout: "", stderr: String(err) };
  }
};

export type RouteFix =
  | { result: "fine" }
  | { result: "moved"; dev: string }
  | { result: "only-route" }
  | { result: "failed"; error: string };

/** Lists the default routes and moves the robot's behind the others, if it's in front. */
export function keepRobotRouteBehind(
  network: string,
  robotInterfaces: string[],
  run: Run = runIp,
): RouteFix {
  if (robotInterfaces.length === 0) return { result: "fine" };
  const listed = run(["-j", "-4", "route", "show", "default"]);
  if (!listed.ok) return { result: "failed", error: listed.stderr.trim() || "ip didn't run" };
  let routes: DefaultRoute[];
  try {
    routes = JSON.parse(listed.stdout || "[]") as DefaultRoute[];
  } catch {
    return { result: "failed", error: "couldn't read the routes" };
  }
  const plan = planRoutes(routes, network, robotInterfaces);
  if (plan.action === "none") return { result: plan.reason };
  const { route, metric } = plan;
  if (!route.gateway) return { result: "failed", error: "the robot's route has no gateway" };
  const where = ["default", "via", route.gateway, "dev", route.dev];
  if (!plan.behindExists) {
    const added = run(["route", "add", ...where, "metric", String(metric)]);
    if (!added.ok && !/exists/i.test(added.stderr)) {
      return { result: "failed", error: added.stderr.trim() };
    }
  }
  const removed = run([
    "route",
    "del",
    ...where,
    ...(route.metric === undefined ? [] : ["metric", String(route.metric)]),
  ]);
  if (!removed.ok) return { result: "failed", error: removed.stderr.trim() };
  return { result: "moved", dev: route.dev };
}
