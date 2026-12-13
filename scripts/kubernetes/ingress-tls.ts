import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { runCommand } from "./command";
import { serviceAccountConfiguration } from "./kubernetes-api";

type Execute = (
  args: readonly string[],
  input?: string,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export type RenewIngressTLSInput = {
  namespace: string;
  release: string;
  secretName: string;
  edgeDeployment?: string;
  caFile?: string;
  caKeyFile?: string;
  stateDirectory?: string;
  hosts: string[];
  execute?: Execute;
  now?: Date;
};

const day = 24 * 60 * 60 * 1000;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const dnsNameSchema = z
  .string()
  .min(1)
  .max(253)
  .refine((value) => value.split(".").every((label) => dnsLabel.test(label)));
const dnsSegment = (max: number) => z.string().max(max).regex(dnsLabel);
const tlsHostSchema = z
  .string()
  .max(253)
  .refine((value) => {
    const name = value.startsWith("*.") ? value.slice(2) : value;
    return dnsNameSchema.safeParse(name).success && isIP(name) === 0;
  });
const nonEmptyString = z.string().refine((value) => value.trim().length > 0);
const base64BytesSchema = z
  .string()
  .min(1)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
  .transform((value, ctx) => {
    const bytes = Buffer.from(value, "base64");
    if (bytes.toString("base64") !== value) {
      ctx.addIssue({ code: "custom", message: "invalid base64" });
      return z.NEVER;
    }
    return bytes;
  });
const identityInputSchema = z.object({
  namespace: dnsSegment(63),
  release: dnsSegment(53),
  secretName: dnsNameSchema,
  edgeDeployment: dnsSegment(63).optional(),
});
const secretSchema = z.object({
  type: z.literal("kubernetes.io/tls"),
  metadata: z.object({
    name: z.string(),
    namespace: z.string(),
    uid: nonEmptyString,
    resourceVersion: nonEmptyString,
    deletionTimestamp: z.null().optional(),
    labels: z.record(z.string(), z.unknown()),
    annotations: z.record(z.string(), z.unknown()),
  }),
  data: z.record(z.string(), z.unknown()),
});
const savedIdentitySchema = z
  .object({
    schema: z.literal(1),
    namespace: z.string(),
    release: z.string(),
    secretName: z.string(),
    hosts: z.array(tlsHostSchema).min(1),
    "ca.crt": z.string(),
    "ca.key": z.string(),
    "tls.crt": base64BytesSchema,
    "tls.key": base64BytesSchema,
  })
  .strict();

function canonicalHosts(hosts: unknown) {
  const parsed = z.array(tlsHostSchema).min(1).safeParse(hosts);
  if (!parsed.success)
    throw new Error("Ingress TLS requires DNS hosts with wildcards only in a leading '*.' label");
  return [...new Set(parsed.data)].sort();
}
function exactHosts(value: unknown, hosts: string[]) {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  const canonical = canonicalHosts(parsed);
  return (
    Array.isArray(parsed) &&
    parsed.length === canonical.length &&
    JSON.stringify(canonical) === JSON.stringify(hosts)
  );
}
function secretData(value: unknown) {
  const parsed = base64BytesSchema.safeParse(value);
  if (!parsed.success) throw new Error("Ingress TLS Secret has invalid certificate data");
  return parsed.data;
}
function certificate(pem: Buffer) {
  // X509Certificate otherwise accepts the first certificate and ignores trailing
  // material. This installation owns exactly one retained root and one leaf.
  if (
    !/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\s*$/.test(
      pem.toString("utf8").trim(),
    )
  )
    throw new Error("Ingress TLS requires a single PEM certificate");
  return new X509Certificate(pem);
}
function validAt(cert: X509Certificate, now: number) {
  return now >= Date.parse(cert.validFrom) && now < Date.parse(cert.validTo);
}
function validateLeaf(
  pem: Buffer,
  key: Buffer,
  root: X509Certificate,
  hosts: string[],
  now: number,
  allowExpired = false,
) {
  try {
    const leaf = certificate(pem);
    // Node quotes/escapes ambiguous SANs. Accept only plain DNS entries, not
    // quoted strings, other GeneralName types, CN fallback or partial wildcards.
    const sans = leaf.subjectAltName?.split(", ").map((entry) => {
      if (!entry.startsWith("DNS:") || !tlsHostSchema.safeParse(entry.slice(4)).success)
        throw new Error();
      return entry.slice(4);
    });
    if (
      leaf.ca ||
      now < Date.parse(leaf.validFrom) ||
      (!allowExpired && !validAt(leaf, now)) ||
      !leaf.checkIssued(root) ||
      !leaf.verify(root.publicKey) ||
      !leaf.checkPrivateKey(createPrivateKey(key)) ||
      !sans ||
      sans.length !== hosts.length ||
      JSON.stringify(sans.sort()) !== JSON.stringify(hosts)
    )
      throw new Error();
    return leaf;
  } catch {
    throw new Error(
      "Ingress TLS leaf must match its key, exact DNS hosts and retained CA, without a future start date",
    );
  }
}
function result(status: "current" | "renewed", cert: X509Certificate) {
  return {
    status,
    expiresAt: new Date(cert.validTo).toISOString(),
    fingerprint256: cert.fingerprint256,
  };
}

async function retainIdentity(
  input: RenewIngressTLSInput,
  hosts: string[],
  root: X509Certificate,
  rootKey: Buffer,
  data: Record<string, unknown>,
  now: number,
) {
  if (input.stateDirectory === undefined) return;
  try {
    if (!isAbsolute(input.stateDirectory)) throw new Error();
    const directory = resolve(input.stateDirectory);
    const parent = dirname(directory);
    const uid = process.getuid?.();
    const owner = await lstat(parent);
    if (
      uid === undefined ||
      !owner.isDirectory() ||
      owner.uid !== uid ||
      (owner.mode & 0o022) !== 0 ||
      (await realpath(parent)) !== parent
    )
      throw new Error();
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error();
    }
    const directoryStat = await lstat(directory);
    if (
      !directoryStat.isDirectory() ||
      directoryStat.uid !== uid ||
      (directoryStat.mode & 0o7777) !== 0o700 ||
      (await realpath(directory)) !== directory
    )
      throw new Error();
    const path = join(directory, "identity.json");
    const identity = {
      schema: 1,
      namespace: input.namespace,
      release: input.release,
      secretName: input.secretName,
      hosts,
      "ca.crt": secretData(data["ca.crt"]).toString("base64"),
      "ca.key": rootKey.toString("base64"),
      "tls.crt": secretData(data["tls.crt"]).toString("base64"),
      "tls.key": secretData(data["tls.key"]).toString("base64"),
    };
    try {
      const file = await open(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(`${JSON.stringify(identity)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error();
    }
    const fileStat = await lstat(path);
    if (
      !fileStat.isFile() ||
      fileStat.uid !== uid ||
      fileStat.nlink !== 1 ||
      (fileStat.mode & 0o7777) !== 0o600 ||
      (await realpath(path)) !== path
    )
      throw new Error();
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await file.stat();
      if (opened.ino !== fileStat.ino || opened.dev !== fileStat.dev || opened.size > 1024 * 1024)
        throw new Error();
      const saved = savedIdentitySchema.parse(JSON.parse(await file.readFile("utf8")));
      if (
        saved.namespace !== input.namespace ||
        saved.release !== input.release ||
        saved.secretName !== input.secretName ||
        !exactHosts(saved.hosts, hosts) ||
        saved["ca.crt"] !== identity["ca.crt"] ||
        saved["ca.key"] !== identity["ca.key"]
      )
        throw new Error();
      // The first saved leaf belongs to the backup identity. Rotation must not
      // rewrite it; an expired restored leaf is reissued by the init container.
      validateLeaf(saved["tls.crt"], saved["tls.key"], root, hosts, now, true);
    } finally {
      await file.close();
    }
  } catch {
    throw new Error(
      "Ingress TLS backup identity is unsafe or does not match the retained installation",
    );
  }
}

export async function renewIngressTLS(input: RenewIngressTLSInput) {
  if (!identityInputSchema.safeParse(input).success)
    throw new Error("Ingress TLS requires an exact Namespace, Helm release and Secret name");
  const hosts = canonicalHosts(input.hosts);
  const now = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(now)) throw new Error("Ingress TLS requires a valid observation time");
  const execute: Execute =
    input.execute ??
    ((args, body) => runCommand(args, body, { timeoutMS: 15_000, outputBytes: 1024 * 1024 }));
  async function command(args: string[], body: string | undefined, failure: string) {
    try {
      const observed = await execute(args, body);
      if (observed.exitCode !== 0) throw new Error();
      return observed.stdout;
    } catch {
      // Neither kubectl nor OpenSSL diagnostics may disclose Secret bodies or keys.
      throw new Error(failure);
    }
  }
  const directory = await mkdtemp(join(tmpdir(), "kabiro-ingress-tls-"));
  const privateFile = async (name: string, value: string | Buffer) => {
    const path = join(directory, name);
    await writeFile(path, value, { mode: 0o600, flag: "wx" });
    return path;
  };
  try {
    const kubeconfig = await privateFile(
      "kubeconfig.json",
      JSON.stringify(serviceAccountConfiguration()),
    );
    const kubectl = [
      "kubectl",
      "--kubeconfig",
      kubeconfig,
      "--context",
      "kabiro",
      "--request-timeout=10s",
      "--namespace",
      input.namespace,
    ];
    const observed = await command(
      [...kubectl, "get", "secret", input.secretName, "-o", "json"],
      undefined,
      "Ingress TLS Secret observation failed",
    );
    let rawSecret: unknown;
    try {
      rawSecret = JSON.parse(observed);
    } catch {
      throw new Error("Ingress TLS Secret observation is malformed");
    }
    const parsedSecret = secretSchema.safeParse(rawSecret);
    if (!parsedSecret.success)
      throw new Error("Ingress TLS Secret does not match the retained installation ownership");
    const { metadata, data } = parsedSecret.data;
    const { labels, annotations } = metadata;
    let matchingHosts = false;
    try {
      matchingHosts =
        typeof annotations["kabiro.dev/tls-hosts"] === "string" &&
        exactHosts(annotations["kabiro.dev/tls-hosts"], hosts);
    } catch {
      // Invalid annotation JSON is an ownership mismatch, never a new host set.
    }
    if (
      metadata.name !== input.secretName ||
      metadata.namespace !== input.namespace ||
      labels["app.kubernetes.io/name"] !== "kabiro" ||
      labels["app.kubernetes.io/instance"] !== input.release ||
      labels["app.kubernetes.io/component"] !== "ingress-tls" ||
      !matchingHosts
    )
      throw new Error("Ingress TLS Secret does not match the retained installation ownership");
    let root: X509Certificate;
    let rootPEM: Buffer;
    let rootKey: Buffer;
    try {
      [rootPEM, rootKey] = await Promise.all([
        readFile(input.caFile ?? "/run/kabiro/ingress-ca/ca.crt"),
        readFile(input.caKeyFile ?? "/run/kabiro/ingress-ca/ca.key"),
      ]);
      root = certificate(rootPEM);
      if (
        !root.ca ||
        root.subject !== root.issuer ||
        !root.verify(root.publicKey) ||
        !root.checkPrivateKey(createPrivateKey(rootKey)) ||
        !validAt(root, now) ||
        !certificate(secretData(data["ca.crt"])).raw.equals(root.raw)
      )
        throw new Error();
    } catch {
      throw new Error(
        "Ingress TLS retained root CA, key and Secret trust do not match or are invalid",
      );
    }
    const leaf = validateLeaf(
      secretData(data["tls.crt"]),
      secretData(data["tls.key"]),
      root,
      hosts,
      now,
      true,
    );
    await retainIdentity(input, hosts, root, rootKey, data, now);
    if (Date.parse(leaf.validTo) - now > 30 * day) return result("current", leaf);
    if (Date.parse(root.validTo) - now < 100 * day)
      throw new Error(
        "Ingress TLS retained root CA has less than 100 days remaining; renewal refused",
      );

    // Snapshot the validated signer; a projected volume refresh must not change
    // the CA identity between validation and signing. Never update that CA.
    const caFile = await privateFile("ca.crt", rootPEM);
    const caKeyFile = await privateFile("ca.key", rootKey);
    const keyFile = await privateFile("tls.key", "");
    const csrFile = join(directory, "tls.csr");
    const certFile = join(directory, "tls.crt");
    const configFile = await privateFile(
      "request.cnf",
      "[req]\nprompt = no\ndistinguished_name = dn\n[dn]\nCN = Kabiro ingress\n",
    );
    const extensionsFile = await privateFile(
      "leaf.cnf",
      [
        "[leaf]",
        "basicConstraints = critical,CA:FALSE",
        "keyUsage = critical,digitalSignature",
        "extendedKeyUsage = serverAuth",
        "subjectAltName = @hosts",
        "[hosts]",
        ...hosts.map((host, index) => `DNS.${index + 1} = ${host}`),
        "",
      ].join("\n"),
    );
    await command(
      [
        "openssl",
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-pkeyopt",
        "ec_param_enc:named_curve",
        "-nodes",
        "-sha256",
        "-config",
        configFile,
        "-keyout",
        keyFile,
        "-out",
        csrFile,
      ],
      undefined,
      "Ingress TLS leaf key and request generation failed",
    );
    const serial = randomBytes(16);
    serial[0] = (serial[0] ?? 0) | 0x80;
    await command(
      [
        "openssl",
        "x509",
        "-req",
        "-in",
        csrFile,
        "-CA",
        caFile,
        "-CAkey",
        caKeyFile,
        "-set_serial",
        `0x${serial.toString("hex")}`,
        "-days",
        "90",
        "-sha256",
        "-extfile",
        extensionsFile,
        "-extensions",
        "leaf",
        "-out",
        certFile,
      ],
      undefined,
      "Ingress TLS leaf signing failed",
    );
    const [nextPEM, nextKey] = await Promise.all([readFile(certFile), readFile(keyFile)]);
    // Signing can cross a certificate notBefore second. Validate the new leaf
    // at completion, not at the older observation used for renewal eligibility.
    const next = validateLeaf(nextPEM, nextKey, root, hosts, (input.now ?? new Date()).getTime());
    const patch = [
      { op: "test", path: "/metadata/uid", value: metadata["uid"] },
      { op: "test", path: "/metadata/resourceVersion", value: metadata["resourceVersion"] },
      { op: "replace", path: "/data/tls.crt", value: nextPEM.toString("base64") },
      { op: "replace", path: "/data/tls.key", value: nextKey.toString("base64") },
    ];
    // One dispatch only. A lost response is unconfirmed, not permission to retry;
    // the next scheduled invocation observes the current, exactly named Secret.
    // Pinned kubectl reads patch-file as a path, including a literal "-".
    // Linux cannot reopen Bun's stdin socketpair through /dev/stdin, so use a
    // private regular file, never Secret data in argv or command diagnostics.
    const patchFile = await privateFile("patch.json", JSON.stringify(patch));
    await command(
      [
        ...kubectl,
        "patch",
        "secret",
        input.secretName,
        "--type=json",
        `--patch-file=${patchFile}`,
        "-o",
        "name",
      ],
      undefined,
      "Ingress TLS patch was not confirmed; observe the Secret before another renewal",
    );
    if (input.edgeDeployment) {
      const edgePatch = {
        spec: {
          template: {
            metadata: {
              annotations: {
                "kabiro.dev/tls-rotated-at": new Date(
                  (input.now ?? new Date()).getTime(),
                ).toISOString(),
              },
            },
          },
        },
      };
      const edgePatchFile = await privateFile("edge-patch.json", JSON.stringify(edgePatch));
      await command(
        [
          ...kubectl,
          "patch",
          "deployment",
          input.edgeDeployment,
          "--type=merge",
          `--patch-file=${edgePatchFile}`,
          "-o",
          "name",
        ],
        undefined,
        "Ingress TLS edge deployment reload patch failed",
      );
    }
    return result("renewed", next);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const secretName = process.env["KABIRO_INGRESS_TLS_SECRET"] ?? "";
    const edgeDeployment =
      process.env["KABIRO_EDGE_DEPLOYMENT"] ??
      (secretName.endsWith("-ingress-tls")
        ? `${secretName.slice(0, -"-ingress-tls".length)}-edge`
        : undefined);
    console.log(
      JSON.stringify(
        await renewIngressTLS({
          namespace: process.env["KABIRO_NAMESPACE"] ?? "",
          release: process.env["KABIRO_HELM_RELEASE"] ?? "",
          secretName,
          ...(edgeDeployment ? { edgeDeployment } : {}),
          hosts: JSON.parse(process.env["KABIRO_INGRESS_TLS_HOSTS"] ?? "null"),
          ...(process.env["KABIRO_INGRESS_TLS_STATE_DIRECTORY"] !== undefined
            ? { stateDirectory: process.env["KABIRO_INGRESS_TLS_STATE_DIRECTORY"] }
            : {}),
        }),
      ),
    );
  } catch (cause) {
    // Only our bounded infrastructure messages are safe for Job diagnostics.
    // Parser, subprocess and filesystem errors must not echo caller input or keys.
    const detail =
      cause instanceof Error && cause.message.startsWith("Ingress TLS ")
        ? `: ${cause.message}`
        : "";
    console.error(
      `Ingress TLS renewal failed; verify the retained CA, Secret ownership and access${detail}`,
    );
    process.exitCode = 1;
  }
}
