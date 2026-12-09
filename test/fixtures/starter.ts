import { expect } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, normalize, resolve } from "node:path";
import type { Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { nativeActor } from "#runtime-kubernetes/substrate-control";
import { nativeRuntimeArchitecture } from "#runtime-kubernetes/substrate-profile";
import { runtimeAttemptSchema } from "../../apps/kabiro/src/coding/runtime/contracts";
import { starterFiles } from "../../apps/kabiro/src/platform/setup/starter";
import { ownedPostgresServer, ownedTestDatabase } from "./postgres-server";

// Controlled source/controller tests only. These references are not published
// images, and must never be supplied to a live native runtime.
export const controlledStarterInput = {
  platform: "linux/arm64",
  images: {
    platform: "linux/arm64",
    development: `registry.example.invalid/controlled-starter-work@sha256:${"a".repeat(64)}`,
    postgres: `registry.example.invalid/controlled-starter-postgres@sha256:${"b".repeat(64)}`,
  },
};

// Direct controller tests run in this process, not the owned Kabiro child.
// Install only this test's catalog/selection, then restore both exact old values.
export async function installControlledStarterCatalog(nativeConfiguration: string) {
  const configuration = JSON.parse(await readFile(nativeConfiguration, "utf8"));
  if (configuration.deployment !== "owned-test")
    throw new Error("Controlled Starter images must not be used by a live native installation");
  const platform = `linux/${nativeRuntimeArchitecture(configuration.runtime)}`;
  const catalogKey = "KABIRO_STARTER_IMAGES";
  const configurationKey = "KABIRO_SUBSTRATE_WORKSPACES_CONFIGURATION";
  const previous = [process.env[catalogKey], process.env[configurationKey]];
  process.env[catalogKey] = JSON.stringify({ ...controlledStarterInput.images, platform });
  process.env[configurationKey] = nativeConfiguration;
  return () => {
    for (const [index, key] of [catalogKey, configurationKey].entries()) {
      const value = previous[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

// A fresh authored checkout, build output and database for every proof.
// No retained Kabiro process, repository, user or runtime is touched.
export async function starterApplication() {
  const id = crypto.randomUUID();
  const directory = resolve(".kabiro/test-results/starters", id);
  const identity = process.env["KABIRO_TEST_POSTGRES"];
  const server = identity ? undefined : await ownedPostgresServer();
  const postgres = identity ? JSON.parse(identity) : server?.identity;
  let database: Awaited<ReturnType<typeof ownedTestDatabase>> | undefined;
  const children: ReturnType<typeof Bun.spawn>[] = [];
  const logs: Promise<void>[] = [];
  async function dispose() {
    for (const child of children) {
      if (child.exitCode === null) child.kill("SIGKILL");
      await child.exited;
    }
    await Promise.all(logs);
    await database?.dispose();
    await server?.dispose();
  }
  try {
    if (!postgres) throw new Error("Owned Starter PostgreSQL identity is missing");
    database = await ownedTestDatabase(postgres, id, false, "template0");
    const env = {
      ...process.env,
      DATABASE_URL: database.url,
      BETTER_AUTH_SECRET: `owned-starter-${id}`,
      NODE_ENV: "development",
    };
    for (const file of await starterFiles(controlledStarterInput)) {
      const path = resolve(directory, file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
    }
    await symlink(
      resolve("templates/starter-app/node_modules"),
      resolve(directory, "node_modules"),
    );
    return {
      directory,
      env,
      async command(args: string[]) {
        const child = Bun.spawn(args, {
          cwd: directory,
          env: { ...env, NODE_ENV: "production" },
          stdout: "pipe",
          stderr: "pipe",
        });
        children.push(child);
        const [stdout, stderr, status] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (status !== 0) throw new Error(`Starter ${args.join(" ")} failed: ${stdout}\n${stderr}`);
        return stdout;
      },
      spawn(args: string[], extra: Record<string, string>) {
        const child = Bun.spawn(args, {
          cwd: directory,
          env: { ...env, ...extra },
          stdout: "pipe",
          stderr: "pipe",
        });
        children.push(child);
        for (const [name, stream] of [
          ["stdout", child.stdout],
          ["stderr", child.stderr],
        ] as const)
          logs.push(
            new Response(stream)
              .text()
              .then((body) =>
                writeFile(resolve(directory, `server-${children.length}-${name}.log`), body),
              ),
          );
        return child;
      },
      async sessionPath() {
        return (
          await this.command([
            "node",
            "--input-type=module",
            "-e",
            'const { sessionFunctionPath } = await import("./test/session.ts"); console.log(await sessionFunctionPath());',
          ])
        ).trim();
      },
      dispose,
    };
  } catch (cause) {
    await dispose();
    throw cause;
  }
}

function nodeCommand(source: string) {
  return `node -e 'eval(Buffer.from("${Buffer.from(source).toString("base64")}","base64").toString())'`;
}

type StarterProbe = {
  id: string;
  dirtyPath: string;
  stagedPath: string;
  untrackedPath: string;
  appURL?: string;
  // Local producer tests use their own image-free temporary directory. Native
  // qualification still requires the /home/node path checked by its evidence guard.
  rootfsPath?: string;
  previousProcess?: { pid: number; instanceID: string };
};

// Only an owned Work process runs this script. Its random nonce stays in the
// server's RAM (never a saved file); the Unix socket identifies the owned probe.
export function starterProbeCommand(
  probe: StarterProbe,
  mode: "create" | "observe" | "restart" | "dispose",
) {
  z.uuid().parse(probe.id);
  if (mode === "restart")
    z.object({ pid: z.number().int().positive(), instanceID: z.uuid() }).parse(
      probe.previousProcess,
    );
  const appURL = new URL(probe.appURL ?? "http://127.0.0.1:4300/health");
  if (
    appURL.protocol !== "http:" ||
    appURL.hostname !== "127.0.0.1" ||
    appURL.username ||
    appURL.password ||
    appURL.search ||
    appURL.hash
  )
    throw Error("Starter probe App must be an owned loopback endpoint");
  for (const path of [probe.dirtyPath, probe.stagedPath, probe.untrackedPath])
    if (!/^[a-zA-Z0-9_./-]+$/.test(path) || path.split("/").includes("..") || path.startsWith("/"))
      throw Error("Starter probe paths must stay inside its owned checkout");
  const socket = `/tmp/kabiro-starter-${probe.id}.sock`;
  const rootfsPath = probe.rootfsPath ?? `/home/node/kabiro-starter-${probe.id}.rootfs`;
  if (
    !isAbsolute(rootfsPath) ||
    normalize(rootfsPath) !== rootfsPath ||
    rootfsPath.includes("\0") ||
    !rootfsPath.endsWith(`/kabiro-starter-${probe.id}.rootfs`)
  )
    throw Error("Starter rootfs witness must have its exact owned absolute filename");
  const child = `const http=require("node:http"),crypto=require("node:crypto"),fs=require("node:fs");
const nonce=crypto.randomUUID();let counter=0;
const server=http.createServer((request,response)=>{
 const url=new URL(request.url,"http://probe");
 if(url.searchParams.get("key")!==${JSON.stringify(probe.id)}){response.writeHead(403).end();return}
 if(request.method==="DELETE"){response.end('{"disposed":true}');server.close(()=>process.exit(0));return}
 response.setHeader("content-type","application/json");
 response.end(JSON.stringify({pid:process.pid,instanceID:process.argv[1],memoryNonce:nonce,challenge:url.searchParams.get("challenge"),counter:++counter}));
});
server.listen(${JSON.stringify(socket)});setTimeout(()=>server.close(()=>process.exit(0)),1800000).unref();`;
  return nodeCommand(`(async()=>{
const fs=require("node:fs"),http=require("node:http"),crypto=require("node:crypto"),cp=require("node:child_process");
const socket=${JSON.stringify(socket)},key=${JSON.stringify(probe.id)},mode=${JSON.stringify(mode)},previous=${JSON.stringify(probe.previousProcess ?? null)};
const rootfsPath=${JSON.stringify(rootfsPath)},rootfsContent="kabiro-starter-rootfs:"+key+"\\n";
if(mode==="create")fs.writeFileSync(rootfsPath,rootfsContent,{flag:"wx",mode:0o600});
function rootfs(){
 const stat=fs.lstatSync(rootfsPath,{bigint:true});
 if(!stat.isFile()||stat.nlink!==1n||fs.readFileSync(rootfsPath,"utf8")!==rootfsContent)
  throw Error("Owned image-backed rootfs witness changed");
 return {path:rootfsPath,sha256:crypto.createHash("sha256").update(rootfsContent).digest("hex"),mtimeNs:stat.mtimeNs.toString()};
}
// Observe/restart must never recreate missing ROOTFS state or reset its mtime.
const rootfsEvidence=mode==="dispose"&&!fs.existsSync(rootfsPath)?undefined:rootfs();
if(mode==="restart"){
 let args="";
 try{args=process.platform==="linux"?fs.readFileSync("/proc/"+previous.pid+"/cmdline","utf8"):
  cp.execFileSync("ps",["-p",String(previous.pid),"-o","args="],{encoding:"utf8",stdio:["ignore","pipe","ignore"]});
 }catch(error){if(process.platform==="linux"&&error.code!=="ENOENT")throw error;
  if(process.platform!=="linux"&&error.status!==1)throw error}
 if(args.includes(previous.instanceID))throw Error("ROOTFS retained the old probe process; restart is not proven");
}
function request(method,challenge){return new Promise((resolve,reject)=>{
 const q=http.request({socketPath:socket,method,path:"/?"+new URLSearchParams({key,challenge})},r=>{
 let text="";r.on("data",c=>{text+=c;if(text.length>4096)q.destroy(Error("Probe response exceeds bound"))});
 r.on("end",()=>{try{if(r.statusCode!==200)throw Error("Probe refused request");resolve(JSON.parse(text))}catch(e){reject(e)}});
 });q.setTimeout(1000,()=>q.destroy(Error("Probe timed out")));q.on("error",reject);q.end();
})}
const challenge=crypto.randomUUID();let processEvidence;
try{processEvidence=await request(mode==="dispose"?"DELETE":"GET",challenge);
 if(mode==="restart")throw Error("ROOTFS retained the old probe process; restart is not proven");
}catch(error){
 if(!["ENOENT","ECONNREFUSED"].includes(error.code))throw error;
 if(mode==="observe")throw Error("MEMORY probe did not continue");
 if(mode!=="dispose"){
  if(fs.existsSync(socket)){if(!fs.lstatSync(socket).isSocket())throw Error("Owned probe path is not a socket");fs.unlinkSync(socket)}
  cp.spawn(process.execPath,["-e",${JSON.stringify(child)},crypto.randomUUID()],{detached:true,stdio:"ignore",env:{PATH:process.env.PATH||"/usr/bin:/bin"}}).unref();
  for(let tries=0;tries<100;tries++){try{processEvidence=await request("GET",challenge);break}catch(e){
   if(!["ENOENT","ECONNREFUSED"].includes(e.code))throw e;await new Promise(r=>setTimeout(r,50));
  }}
  if(!processEvidence)throw Error("Owned probe did not start");
 }
}
if(mode==="dispose"){if(rootfsEvidence)fs.unlinkSync(rootfsPath);console.log(JSON.stringify({disposed:true}));return}
function file(path){return {path,sha256:crypto.createHash("sha256").update(fs.readFileSync(path)).digest("hex"),
 gitStatus:cp.execFileSync("git",["status","--porcelain","--untracked-files=all","--",path],{encoding:"utf8"}).trimEnd()}}
let appStatus=0;const until=Date.now()+30000;
while(Date.now()<until){try{appStatus=(await fetch(${JSON.stringify(appURL.href)},{signal:AbortSignal.timeout(1000)})).status}catch{}
 if(appStatus===200)break;await new Promise(r=>setTimeout(r,250))}
if(appStatus!==200)throw Error("Starter App did not become healthy");
const bootID=(process.platform==="linux"?fs.readFileSync("/proc/sys/kernel/random/boot_id","utf8"):
 cp.execFileSync("sysctl",["-n","kern.bootsessionuuid"],{encoding:"utf8"})).trim().toLowerCase();
console.log(JSON.stringify({process:{...processEvidence,bootID},rootfs:rootfsEvidence,appStatus,
 dirtySource:file(${JSON.stringify(probe.dirtyPath)}),stagedSource:file(${JSON.stringify(probe.stagedPath)}),
 untrackedSource:file(${JSON.stringify(probe.untrackedPath)})}));
})().catch(error=>{console.error(error);process.exitCode=1})`);
}

const starterRetainedObservationSchema = z.object({
  attemptID: z.uuid(),
  workspaceID: z.uuid(),
  projectID: z.uuid(),
  generation: z.string().regex(/^[1-9][0-9]*$/),
  // Read-only observation can see transitions; qualification below still
  // requires ready -> paused/detached -> ready.
  state: z.string().min(1),
  actor: nativeActor,
  // Retained grant metadata, not current file availability on suspended compute.
  source: z
    .object({
      workspaceID: z.uuid(),
      actorUID: z.uuid(),
      owner: z.literal("actor"),
      writerEpoch: z.number().int().positive(),
      generation: z.number().int().nonnegative(),
      writable: z.literal(true),
      checkpointID: z.null(),
    })
    .passthrough(),
  inference: z.object({
    agentTurns: z.literal(0),
    agentSessions: z.literal(0),
    modelOperations: z.literal(0),
    modelUsageEntries: z.literal(0),
  }),
});
const checkoutFile = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  gitStatus: z.string().min(1),
});
export const starterActiveObservationSchema = starterRetainedObservationSchema.extend({
  dirtySource: checkoutFile,
  stagedSource: checkoutFile,
  untrackedSource: checkoutFile,
  // Created once on the owned image-backed rootfs, outside durable mounts.
  // The live collector must only read it after Resume, never recreate it.
  rootfs: z.object({
    path: z.templateLiteral(["/home/node/kabiro-starter-", z.uuid(), ".rootfs"]),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    // Decimal bigint serialization preserves nanoseconds without JS rounding.
    mtimeNs: z.string().regex(/^[1-9][0-9]*$/),
  }),
  // Collected from a live long-lived probe: the nonce exists only in RAM,
  // and a fresh challenge advances its counter. A PID or saved file is not proof.
  process: z.object({
    // Read inside the sandbox, not from its host/worker or a saved probe file.
    bootID: z.uuid(),
    pid: z.number().int().positive(),
    instanceID: z.uuid(),
    memoryNonce: z.uuid(),
    challenge: z.uuid(),
    counter: z.number().int().nonnegative(),
  }),
  compiler: z.object({
    commandID: z.uuid(),
    workspaceID: z.uuid(),
    attemptID: z.uuid(),
    state: z.literal("exited"),
    exitCode: z.literal(0),
    stdout: z.string().includes("tsc --noEmit").includes("fail 0"),
  }),
  appStatus: z.literal(200),
});

const starterWorkspaceSchema = z.object({
  workspaceID: z.uuid(),
  runtime: runtimeAttemptSchema.nullable(),
});
const starterFileSchema = z.object({
  content: z.string(),
  version: z.string().min(1),
  nextOffset: z.number().nullable(),
});
const starterCommandSchema = z.object({
  commandID: z.uuid(),
  workspaceID: z.uuid(),
  attemptID: z.uuid(),
  state: z.string(),
  exitCode: z.number().int().nullable(),
});
const starterOutputSchema = starterCommandSchema.extend({
  stdout: z.string(),
  stderr: z.string(),
  outputAvailable: z.literal(true),
  outputLost: z.literal(false),
  stdoutFrom: z.number().int().nonnegative(),
  stderrFrom: z.number().int().nonnegative(),
  stdoutNext: z.number().int().nonnegative(),
  stderrNext: z.number().int().nonnegative(),
});

class StarterNativeToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function starterNativeLifecycle(client: Pick<Client, "callTool">) {
  async function call<T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>) {
    const mayResume = name === "writeFile" || name === "readFile";
    const response = await client.callTool(
      { name, arguments: args },
      {
        timeout:
          mayResume || ["runCommand", "startWorkspace", "pauseWorkspace"].includes(name)
            ? nativeLifecycleWindowMS + 30_000
            : 30_000,
      },
    );
    const text = response.content.find((part) => part.type === "text");
    if (text?.type !== "text") throw Error(`Starter ${name} returned no MCP outcome`);
    if (response.isError) {
      const failure = z
        .object({ error: z.object({ code: z.string(), message: z.string() }) })
        .parse(JSON.parse(text.text));
      throw new StarterNativeToolError(failure.error.code, failure.error.message);
    }
    return schema.parse(JSON.parse(text.text));
  }
  return {
    workspace: (workspaceID: string) =>
      call("getWorkspace", { workspaceID }, starterWorkspaceSchema),
    async file(workspaceID: string, path: string) {
      const value = await call("readFile", { workspaceID, path, limit: 16384 }, starterFileSchema);
      if (value.nextOffset !== null)
        throw Error("Starter proof file exceeds its single-page bound");
      return value;
    },
    async currentFile(workspaceID: string, path: string) {
      const value = await call(
        "readFile",
        { workspaceID, path, location: "container", limit: 16384 },
        starterFileSchema,
      );
      if (value.nextOffset !== null)
        throw Error("Current Starter file exceeds its single-page bound");
      return value;
    },
    save: (workspaceID: string, path: string, content: string, version: string) =>
      call("writeFile", { workspaceID, path, content, version }, z.unknown()),
    // The caller retains the ID before dispatch, including on a lost reply.
    // Reusing it observes that intent; this helper never retries or replaces it.
    start: (workspaceID: string, requestID: string) =>
      call(
        "startWorkspace",
        { workspaceID, requestID: z.uuid().parse(requestID) },
        runtimeAttemptSchema,
      ),
    pause: (workspaceID: string, requestID: string) =>
      call(
        "pauseWorkspace",
        { workspaceID, requestID: z.uuid().parse(requestID) },
        runtimeAttemptSchema,
      ),
    async command(input: { workspaceID: string; attemptID: string; command: string }) {
      const commandID = crypto.randomUUID();
      const started = performance.now();
      let completed = false;
      let stdout = "";
      let stderr = "";
      let stdoutCursor = 0;
      let stderrCursor = 0;
      const selected = {
        commandID,
        workspaceID: input.workspaceID,
        attemptID: input.attemptID,
      };
      try {
        // The shipped Linux Work image must provide GNU timeout. The remote
        // process tree is bounded too, not merely this observer's HTTP request.
        const bounded = `timeout --signal=TERM --kill-after=5s 300s /bin/sh -ec '${input.command.replaceAll("'", "'\\''")}'`;
        const admission = await call(
          "runCommand",
          { requestID: commandID, workspaceID: input.workspaceID, command: bounded, env: {} },
          starterCommandSchema,
        );
        expect(admission).toMatchObject(selected);
        if (!["starting", "running", "exited"].includes(admission.state))
          throw Error(`Starter command ${commandID} admission is ${admission.state}`);
        const deadline = Date.now() + 360_000;
        while (Date.now() < deadline) {
          const page = await call(
            "readCommandOutput",
            { commandID, stdout: stdoutCursor, stderr: stderrCursor },
            starterOutputSchema,
          );
          expect(page).toMatchObject(selected);
          expect(page.stdoutFrom).toBe(stdoutCursor);
          expect(page.stderrFrom).toBe(stderrCursor);
          stdout += page.stdout;
          stderr += page.stderr;
          stdoutCursor = page.stdoutNext;
          stderrCursor = page.stderrNext;
          if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 1_048_576)
            throw Error(`Starter command ${commandID} exceeds its output bound`);
          if (["exited", "cancelled", "failed", "interrupted"].includes(page.state)) {
            completed = true;
            expect(page.state).toBe("exited");
            expect(page.exitCode).toBe(0);
            return {
              ...selected,
              state: page.state,
              exitCode: page.exitCode,
              stdout,
              stderr,
              elapsedMS: Math.round(performance.now() - started),
            };
          }
          await Bun.sleep(250);
        }
        throw Error(`Starter command ${commandID} did not complete within its observation bound`);
      } catch (failure) {
        // A lost admission response does not mean no dispatch. Cancel the same
        // deterministic ID even then; never replay runCommand or Stop compute.
        if (!completed) {
          try {
            const cancelled = await call("cancelCommand", { commandID }, starterCommandSchema);
            expect(cancelled).toMatchObject(selected);
            const deadline = Date.now() + 30_000;
            let observed = cancelled;
            while (!["exited", "cancelled", "failed", "interrupted"].includes(observed.state)) {
              if (Date.now() >= deadline)
                throw Error(`Starter command ${commandID} cancellation remains unconfirmed`);
              observed = await call("getCommand", { commandID }, starterCommandSchema);
              expect(observed).toMatchObject(selected);
              await Bun.sleep(250);
            }
          } catch (cause) {
            // No recorded handle can be cancelled. Keep the original failure
            // or unknown outcome; this is not evidence of successful execution.
            if (!(cause instanceof StarterNativeToolError && cause.code === "not-found"))
              throw new AggregateError(
                [failure, cause],
                `Starter command ${commandID} failed and exact-command cancellation is unconfirmed`,
              );
          }
        }
        throw failure;
      }
    },
  };
}
