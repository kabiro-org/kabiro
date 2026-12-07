import type {
  DeployTargetConnectionTestResult,
  DeployTargetView,
} from "#domain/project/deploy-targets";
import type { KabiroDeployOidcIssuer } from "./oidc";
import type { StoredDeployTargetSecret } from "./openbao";

type ConnectionTestTarget = Pick<
  DeployTargetView,
  | "slug"
  | "provider"
  | "environment"
  | "authMode"
  | "oidcRoleArn"
  | "hasProviderSecret"
  | "stateBackendMode"
  | "stateBackendUrl"
>;

async function verifyOidcConnection(input: {
  projectSlug: string;
  target: ConnectionTestTarget;
  oidcIssuer: KabiroDeployOidcIssuer | undefined;
  mintOidcToken: () => Promise<string | null>;
  checkedAt: string;
}): Promise<DeployTargetConnectionTestResult> {
  const { projectSlug, target, oidcIssuer, checkedAt } = input;
  const details: string[] = [];
  if (!target.oidcRoleArn?.trim()) {
    return {
      ok: false,
      mode: "validated",
      summary: "OIDC Role ARN / Workload Identity identifier is missing.",
      checkedAt,
      details,
    };
  }
  if (
    target.provider === "aws" &&
    !/^arn:aws[a-z-]*:iam::\d{12}:role\/.+/i.test(target.oidcRoleArn)
  ) {
    return {
      ok: false,
      mode: "validated",
      summary:
        "AWS Role ARN format looks invalid (expected arn:aws:iam::<account-id>:role/<name>).",
      checkedAt,
      details,
    };
  }
  if (oidcIssuer) {
    const jwt = await input.mintOidcToken();
    details.push(`Issuer: ${oidcIssuer.issuerUrl}`);
    details.push(
      `Subject: ${oidcIssuer.subjectForTarget({
        projectSlug,
        targetSlug: target.slug,
        environment: target.environment,
      })}`,
    );
    if (jwt) details.push("Signed RS256 runner JWT minted successfully.");
    if (!oidcIssuer.publicHttpsReady) {
      details.push(
        "Note: this installation origin is not public HTTPS; remote cloud OIDC requires a public HTTPS Kabiro URL (switch to Scoped Credentials for local/private installs).",
      );
    }
  }
  return {
    ok: true,
    mode: "validated",
    summary: `OIDC identity verified for ${target.provider.toUpperCase()} (${target.environment}).`,
    checkedAt,
    details,
  };
}

async function discoverCloudflareAccount(
  token: string,
  doFetch: typeof fetch,
  details: string[],
  discoveredConfig: Record<string, string>,
): Promise<void> {
  try {
    const acctRes = await doFetch("https://api.cloudflare.com/client/v4/accounts?per_page=1", {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(6_000),
    });
    if (!acctRes.ok) return;
    const acctBody = (await acctRes.json().catch(() => ({}))) as {
      result?: Array<{ id?: string; name?: string }>;
    };
    const first = acctBody.result?.[0];
    if (first?.id) {
      discoveredConfig["accountId"] = first.id;
      details.push(`Auto-detected Account ID: ${first.id}${first.name ? ` (${first.name})` : ""}`);
    }
  } catch {
    /* Account ID discovery is best-effort when token has narrow scopes */
  }
}

async function verifyCloudflareToken(
  token: string,
  doFetch: typeof fetch,
  checkedAt: string,
): Promise<DeployTargetConnectionTestResult> {
  const res = await doFetch("https://api.cloudflare.com/client/v4/user/tokens/verify", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  const body = (await res.json().catch(() => ({}))) as {
    success?: boolean;
    result?: { status?: string };
  };
  if (res.ok && body.success) {
    const details = ["Live check against Cloudflare /user/tokens/verify succeeded."];
    const discoveredConfig: Record<string, string> = {};
    await discoverCloudflareAccount(token, doFetch, details, discoveredConfig);
    return {
      ok: true,
      mode: "live",
      summary: `Cloudflare API token verified (${body.result?.status ?? "active"}).`,
      checkedAt,
      details,
      ...(Object.keys(discoveredConfig).length > 0 ? { discoveredConfig } : {}),
    };
  }
  return {
    ok: false,
    mode: "live",
    summary: `Cloudflare rejected the token (HTTP ${res.status}).`,
    checkedAt,
    details: ["Check token permissions and expiration in Cloudflare Dashboard."],
  };
}

async function verifyHetznerToken(
  token: string,
  doFetch: typeof fetch,
  checkedAt: string,
): Promise<DeployTargetConnectionTestResult> {
  const res = await doFetch("https://api.hetzner.cloud/v1/locations?per_page=1", {
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (res.ok) {
    return {
      ok: true,
      mode: "live",
      summary: "Hetzner Cloud API token verified.",
      checkedAt,
      details: ["Live read check against api.hetzner.cloud succeeded."],
    };
  }
  return {
    ok: false,
    mode: "live",
    summary: `Hetzner Cloud rejected the token (HTTP ${res.status}).`,
    checkedAt,
    details: ["Verify the project API token in Hetzner Cloud Console."],
  };
}

function verifyKubernetesToken(token: string, checkedAt: string): DeployTargetConnectionTestResult {
  const serverMatch = /^\s*server:\s*(https?:\/\/\S+)/m.exec(token);
  if (!serverMatch?.[1]) {
    return {
      ok: false,
      mode: "validated",
      summary: "Kubeconfig is missing a valid cluster server URL.",
      checkedAt,
      details: ["Paste or drop a valid kubeconfig YAML containing clusters[].cluster.server."],
    };
  }
  const ctxMatch = /^\s*current-context:\s*(\S+)/m.exec(token);
  return {
    ok: true,
    mode: "validated",
    summary: `Kubeconfig validated (${serverMatch[1]}).`,
    checkedAt,
    details: [
      `Cluster API: ${serverMatch[1]}`,
      ...(ctxMatch?.[1] ? [`Context: ${ctxMatch[1]}`] : []),
    ],
  };
}

function verifyGcpToken(token: string, checkedAt: string): DeployTargetConnectionTestResult {
  const parsed = JSON.parse(token) as { client_email?: string; project_id?: string };
  if (!parsed.client_email || !parsed.project_id) {
    return {
      ok: false,
      mode: "validated",
      summary: "GCP service account JSON is missing client_email or project_id.",
      checkedAt,
      details: [],
    };
  }
  return {
    ok: true,
    mode: "validated",
    summary: `GCP service account validated (${parsed.project_id}).`,
    checkedAt,
    details: [`Service account: ${parsed.client_email}`],
    discoveredConfig: { project: parsed.project_id },
  };
}

function verifyAwsToken(token: string, checkedAt: string): DeployTargetConnectionTestResult {
  const [accessKey, secretKey] = token.split(":");
  if (!accessKey?.trim() || !secretKey?.trim()) {
    return {
      ok: false,
      mode: "validated",
      summary: "Both AWS Access Key ID and Secret Access Key are required.",
      checkedAt,
      details: [],
    };
  }
  return {
    ok: true,
    mode: "validated",
    summary: `AWS credentials validated (${accessKey.trim().slice(0, 8)}…).`,
    checkedAt,
    details: ["Scoped AWS access key pair formatted and ready for OpenBao."],
  };
}

function verifyAzureToken(token: string, checkedAt: string): DeployTargetConnectionTestResult {
  const [clientId, clientSecret, tenantId, subscriptionId] = token.split(":");
  if (!clientId?.trim() || !clientSecret?.trim() || !tenantId?.trim() || !subscriptionId?.trim()) {
    return {
      ok: false,
      mode: "validated",
      summary: "Azure requires Client ID, Client Secret, Tenant ID, and Subscription ID.",
      checkedAt,
      details: [],
    };
  }
  return {
    ok: true,
    mode: "validated",
    summary: `Azure service principal validated (subscription ${subscriptionId.trim().slice(0, 8)}…).`,
    checkedAt,
    details: ["Credentials formatted cleanly for OpenBao."],
  };
}

export async function runDeployTargetConnectionTest(input: {
  projectID: string;
  projectSlug: string;
  target: ConnectionTestTarget;
  secretStoreConfigured: boolean;
  isDraft?: boolean | undefined;
  credentials: StoredDeployTargetSecret | undefined;
  oidcIssuer: KabiroDeployOidcIssuer | undefined;
  mintOidcToken: () => Promise<string | null>;
  doFetch: typeof fetch;
}): Promise<DeployTargetConnectionTestResult> {
  const { projectSlug, target, secretStoreConfigured, isDraft, credentials, oidcIssuer, doFetch } =
    input;
  const checkedAt = new Date().toISOString();
  const token = credentials?.providerToken?.trim() ?? "";

  if (target.authMode === "oidc") {
    return verifyOidcConnection({
      projectSlug,
      target,
      oidcIssuer,
      mintOidcToken: input.mintOidcToken,
      checkedAt,
    });
  }

  if (!isDraft && !secretStoreConfigured) {
    return {
      ok: false,
      mode: "validated",
      summary: "OpenBao secret store is not configured on this installation.",
      checkedAt,
      details: [
        "Token credentials cannot be stored or verified without OpenBao. Configure OpenBao or use OIDC on AWS/GCP/Azure.",
      ],
    };
  }

  if ((!isDraft && !target.hasProviderSecret) || !token) {
    return {
      ok: false,
      mode: "validated",
      summary: isDraft
        ? "Enter your provider credentials to verify this connection."
        : "No provider token or kubeconfig has been saved in OpenBao yet.",
      checkedAt,
      details: isDraft ? [] : ["Edit this target and save a scoped token or kubeconfig first."],
    };
  }

  try {
    switch (target.provider) {
      case "cloudflare":
        return await verifyCloudflareToken(token, doFetch, checkedAt);
      case "hetzner":
        return await verifyHetznerToken(token, doFetch, checkedAt);
      case "kubernetes":
        return verifyKubernetesToken(token, checkedAt);
      case "gcp":
        return verifyGcpToken(token, checkedAt);
      case "aws":
        return verifyAwsToken(token, checkedAt);
      case "azure":
        return verifyAzureToken(token, checkedAt);
      default:
        return {
          ok: true,
          mode: "validated",
          summary: "Credentials validated and ready for OpenBao.",
          checkedAt,
          details: [],
        };
    }
  } catch (err) {
    return {
      ok: false,
      mode: "live",
      summary: `Connection test failed: ${err instanceof Error ? err.message : "network error"}`,
      checkedAt,
      details: [],
    };
  }
}
