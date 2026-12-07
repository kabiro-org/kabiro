import { inClusterKubernetesBaseURL } from "./kubernetes-api";

// Explicitly select the projected ServiceAccount, rather than relying on a
// workstation-oriented kubectl loader's fallback to localhost:8080. tokenFile
// retains Kubernetes token rotation; no token is copied into this configuration.
export function serviceAccountConfiguration(env: Record<string, string | undefined> = process.env) {
  const server = inClusterKubernetesBaseURL(env);
  if (!server) throw new Error("Kubernetes must supply its in-cluster API address");
  const projected = "/var/run/secrets/kubernetes.io/serviceaccount";
  return {
    apiVersion: "v1",
    kind: "Config",
    clusters: [
      {
        name: "kabiro",
        cluster: {
          server,
          "certificate-authority": `${projected}/ca.crt`,
        },
      },
    ],
    users: [{ name: "kabiro", user: { tokenFile: `${projected}/token` } }],
    contexts: [{ name: "kabiro", context: { cluster: "kabiro", user: "kabiro" } }],
    "current-context": "kabiro",
  };
}
