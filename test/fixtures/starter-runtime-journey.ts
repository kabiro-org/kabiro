import { isAbsolute, normalize } from "node:path";
import { z } from "zod";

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
