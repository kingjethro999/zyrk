/** Explicit local Docker init, build, and run command handlers. */
import { lstat, realpath, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { sha512HexOfFile } from "../util/hash.ts";
import { superviseChild } from "../util/proc.ts";
import {
  entryFile,
  error,
  flags,
  object,
  one,
  output,
  readJson,
  relativeFile,
  runtimeFiles,
  shellQuote,
  within,
  type DeployCommandOptions,
  type Obj,
} from "./deploy-payload.ts";

async function subprocess(
  options: DeployCommandOptions,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  try {
    const result = await superviseChild(command, args, {
      cwd,
      env,
      stdout: options.stdout,
      stderr: options.stderr,
    });
    return result.exitCode;
  } catch {
    throw error(
      "ZYRK_BUILD_FAILED",
      "Cannot launch Docker; install the Docker CLI and enable a reachable BuildKit-capable daemon.",
    );
  }
}

export async function docker(
  options: DeployCommandOptions,
  project: string,
  manifest: Obj,
): Promise<number> {
  const operation = options.args[0];
  if (!["init", "build", "run"].includes(operation ?? ""))
    throw error("ZYRK_USAGE", "Select docker init, build, or run.");
  const f = flags(options.args.slice(1));
  if (operation === "init") {
    for (const key of f.keys())
      if (
        ![
          "--node-image",
          "--cli-artifact",
          "--cli-sha512",
          "--build-script",
          "--entry",
          "--files",
          "--port",
        ].includes(key)
      )
        throw error("ZYRK_USAGE", "Unknown docker init option.");
    const image = one(f, "--node-image");
    if (
      !image ||
      !/^node:(?:24|26)[a-zA-Z0-9._-]*@sha256:[0-9a-f]{64}$/.test(image)
    )
      throw error(
        "ZYRK_USAGE",
        "Docker init requires a supported Node image pinned by sha256 digest.",
      );
    const artifact = relativeFile(one(f, "--cli-artifact") ?? "");
    const digest = one(f, "--cli-sha512");
    if (!digest || !/^[0-9a-f]{128}$/.test(digest))
      throw error(
        "ZYRK_USAGE",
        "Docker init requires the pinned CLI artifact sha512 digest.",
      );
    const actual = await realpath(path.join(project, artifact)).catch(() => {
      throw error("ZYRK_USAGE", "The pinned CLI artifact is missing.");
    });
    if (!within(project, actual) || (await sha512HexOfFile(actual)) !== digest)
      throw error(
        "ZYRK_INTEGRITY_FAILED",
        "The pinned CLI artifact failed its project boundary or digest check.",
      );
    const entry = entryFile(f, manifest),
      files = runtimeFiles(f, manifest);
    if (!files.some((file) => within(file, entry)))
      throw error(
        "ZYRK_DEPLOY_NONRELOCATABLE",
        "The runtime entry must belong to the selected production file set.",
      );
    const build = one(f, "--build-script");
    if (build && /[\x00-\x1f\x7f-\x9f]/.test(build))
      throw error(
        "ZYRK_USAGE",
        "Docker build script name must not contain control characters or newlines.",
      );
    if (
      build &&
      (!object(manifest.scripts) || typeof manifest.scripts[build] !== "string")
    )
      throw error(
        "ZYRK_USAGE",
        "The selected Docker build script is not declared.",
      );
    const portText = one(f, "--port") ?? "3000";
    if (
      !/^\d+$/.test(portText) ||
      Number(portText) < 1 ||
      Number(portText) > 65535
    )
      throw error("ZYRK_USAGE", "Choose a runtime port between 1 and 65535.");
    const artifactJson = JSON.stringify([artifact, "/tmp/zyrk-cli.tgz"]);
    const deployArgs =
      files.map((file) => " --files " + shellQuote(file)).join("") +
      " --entry " +
      shellQuote(entry);
    const dockerfile = `# syntax=docker/dockerfile:1\n# Generated inputs are recorded in zyrk-docker.json; review before building.\nFROM ${image} AS build\nWORKDIR /app\nCOPY ${artifactJson}\nRUN echo '${digest}  /tmp/zyrk-cli.tgz' | sha512sum --check - && npm install --global /tmp/zyrk-cli.tgz && rm /tmp/zyrk-cli.tgz\nENV ZYRK_STORE_DIR=/zyrk-store\nCOPY . .\nRUN --mount=type=secret,id=npmrc,target=/root/.npmrc zyrk fetch --frozen-lockfile\nRUN --network=none zyrk install --frozen-lockfile --offline${build ? " && zyrk run " + shellQuote(build) : ""} && zyrk deploy --out /runtime-output --omit=dev${deployArgs}\nFROM ${image} AS runtime\nWORKDIR /app\nENV NODE_ENV=production\nCOPY --from=build --chown=node:node /runtime-output/ /app/\nUSER node\nEXPOSE ${portText}\nCMD ${JSON.stringify(["node", entry])}\n`;
    const contents: Record<string, string> = {
      Dockerfile: dockerfile,
      ".dockerignore":
        "node_modules\n.git\n.env\n.env.*\n**/.env\n**/.env.*\n.npmrc\n**/.npmrc\n.netrc\n**/.netrc\n**/*.pem\n**/*.key\n.zyrk-local\ndist-runtime\nnpm-debug.log*\n",
      "zyrk-docker.json":
        JSON.stringify(
          {
            schemaVersion: 1,
            nodeImage: image,
            cliArtifact: artifact,
            cliSha512: digest,
            entry,
            files,
            buildScript: build ?? null,
            port: Number(portText),
          },
          null,
          2,
        ) + "\n",
      "ZYRK_DOCKER.md": `Review Dockerfile and .dockerignore before building. Runtime files: ${files.join(", ")}. Runtime entry: node ${entry}. Build script: ${build ?? "none"}. Container port: ${portText}.\n\nThe pinned CLI tarball must remain at its declared path. Dependencies are fetched with an optional BuildKit npmrc secret, then installed, built, and exported without networking or registry secrets. No host node_modules or store enters the runtime image. Adapt build inputs and credential exclusions to your project; generated files do not prove application health. Relocatable JavaScript output from ready private generations is supported, including patches and approved build output. Live workspace runtime closures and a restricted Linux ELF64 N-API native copy recipe are supported. The native v1 recipe is limited to Linux x64 ELF64 addons importing napi_create_int32 and napi_set_named_property (plus validated weak toolchain hooks), with exact installed Node/ABI/profile checks. It copies bytes unchanged and runs no package code during export. Native addons with external libraries, loader search paths, unknown formats or API imports, embedded absolute paths, and arbitrary shell start commands require another validated adapter and are rejected by this exporter. Workspace member payloads include their live files and assets except node_modules; credential filenames and links outside each source root are rejected.\n\nBuild: zyrk docker build --tag your-app:local\nRun: zyrk docker run --tag your-app:local --port ${portText}\nSupply private registry credentials to Docker BuildKit directly with docker build --secret id=npmrc,src=<credential-file> when required; zyrk never embeds them.\n`,
    };
    for (const name of Object.keys(contents))
      if (await lstat(path.join(project, name)).catch(() => null))
        throw error(
          "ZYRK_USAGE",
          "Docker setup files already exist; review or move them before generating new files.",
        );
    const created: string[] = [];
    try {
      for (const [name, content] of Object.entries(contents)) {
        await writeFile(path.join(project, name), content, {
          flag: "wx",
          mode: 0o644,
        });
        created.push(name);
      }
    } catch (cause) {
      for (const name of created)
        await unlink(path.join(project, name)).catch(() => {});
      throw cause;
    }
    output(
      options,
      { files: Object.keys(contents), image, port: Number(portText) },
      `Generated ${Object.keys(contents).join(", ")}. Review them before building; no Docker command ran.`,
    );
    return 0;
  }
  for (const key of f.keys())
    if (key !== "--tag" && !(operation === "run" && key === "--port"))
      throw error("ZYRK_USAGE", `Unknown docker ${operation} option.`);
  const tag = one(f, "--tag");
  if (
    !tag ||
    !/^([a-zA-Z0-9][a-zA-Z0-9._/-]*)(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]*)?$/.test(
      tag,
    )
  )
    throw error(
      "ZYRK_USAGE",
      "Docker build/run requires an explicit local image --tag.",
    );
  const config = await readJson(path.join(project, "zyrk-docker.json"));
  if (
    config.schemaVersion !== 1 ||
    typeof config.port !== "number" ||
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > 65535
  )
    throw error(
      "ZYRK_MANIFEST_INVALID",
      "Docker runtime declaration is invalid.",
    );
  const hostPort = one(f, "--port") ?? String(config.port);
  if (
    operation === "run" &&
    (!/^\d{1,5}$/.test(hostPort) ||
      Number(hostPort) < 1 ||
      Number(hostPort) > 65535)
  )
    throw error(
      "ZYRK_USAGE",
      "Choose an explicit numeric host port between 1 and 65535.",
    );
  const args =
    operation === "build"
      ? ["build", "--tag", tag, "."]
      : ["run", "--rm", "--publish", `${hostPort}:${config.port}`, tag];
  const code = await subprocess(options, "docker", args, project, {
    ...options.env,
    DOCKER_BUILDKIT: "1",
  });
  if (code === 0)
    output(
      options,
      { operation, tag, exitCode: code },
      `Docker ${operation} completed for ${tag}. Application health was not tested.`,
    );
  return code;
}
