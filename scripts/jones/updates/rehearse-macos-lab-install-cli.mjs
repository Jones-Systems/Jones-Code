// Lab-only entry for rehearse-macos-lab.ts. `jones install doctor|closeout` runs the server's own
// command definitions without the full server CLI, whose graph exceeds the lab memory budget.
// `seed-plan HOME PROFILE PLAN_JSON` opens a current plan through the real install-plan store.
const [command, ...rest] = process.argv.slice(2);
if (command === "seed-plan") {
  const [home, profile, planJson] = rest;
  const { createInstallPlanStore } = await import("@t3tools/shared/jones/installPlanStore");
  const plan = JSON.parse(planJson);
  await createInstallPlanStore({ home, profile }).transact(async (snapshot) => {
    if (snapshot.document.current !== null) throw new Error("The lab plan journal is not empty.");
    return {
      document: { ...snapshot.document, current: plan },
      dispositions: snapshot.dispositions,
      result: undefined,
    };
  });
} else if (command === "jones") {
  const [NodeCrypto, NodeRuntime, NodeServices, Effect, Layer, { Command }, NetService, doctor] =
    await Promise.all([
      import("@effect/platform-node/NodeCrypto"),
      import("@effect/platform-node/NodeRuntime"),
      import("@effect/platform-node/NodeServices"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("effect/cli"),
      import("@t3tools/shared/Net"),
      import("../../../apps/server/src/jones/updates/installDoctorCli.ts"),
    ]);
  const jones = Command.make("jones").pipe(Command.withSubcommands([doctor.installDoctorCommand]));
  const cli = Command.make("t3").pipe(Command.withSubcommands([jones]));
  Command.runWith(cli, { version: "0.0.0-rehearsal" })(process.argv.slice(2)).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
    NodeRuntime.runMain,
  );
} else {
  process.stderr.write(
    "Usage: rehearse-macos-lab-install-cli.mjs jones install ... | seed-plan HOME PROFILE PLAN_JSON\n",
  );
  process.exitCode = 64;
}
