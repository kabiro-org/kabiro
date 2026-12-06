import { Match, Switch } from "solid-js";
import type { DeployTargetProvider } from "#domain/project/deploy-targets";

export function ProviderIcon(props: {
  provider: DeployTargetProvider;
  size?: number | undefined;
  class?: string | undefined;
}) {
  const px = () => props.size ?? 16;

  return (
    <span
      class={`inline-grid shrink-0 place-items-center ${props.class ?? ""}`}
      style={{ width: `${px()}px`, height: `${px()}px` }}
      aria-hidden="true"
    >
      <Switch>
        {/* Hetzner Cloud — crisp architectural red H mark */}
        <Match when={props.provider === "hetzner"}>
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ width: `${px()}px`, height: `${px()}px` }}
            fill="none"
            stroke="none"
          >
            <rect x="2" y="2" width="20" height="20" rx="4.5" fill="#D50C2D" />
            <path d="M7.2 6.8h2.6v4h4.4v-4h2.6v10.4h-2.6v-4.1H9.8v4.1H7.2V6.8Z" fill="#FFFFFF" />
          </svg>
        </Match>

        {/* AWS — crisp amber cloud + smile arrow */}
        <Match when={props.provider === "aws"}>
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ width: `${px()}px`, height: `${px()}px` }}
            fill="none"
            stroke="none"
          >
            <path
              d="M7.5 14.5h9.2a3.3 3.3 0 0 0 .5-6.56A4.8 4.8 0 0 0 7.9 6.6 3.7 3.7 0 0 0 7.5 14.5Z"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <path
              d="M5.5 17.5c3.8 2.4 9.2 2.4 13 0"
              stroke="#E68A00"
              stroke-width="1.9"
              stroke-linecap="round"
            />
            <path
              d="M16.6 16.5l2.2.8-.6 2.2"
              stroke="#E68A00"
              stroke-width="1.7"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </Match>

        {/* Kubernetes — crisp 7-spoke cobalt helm wheel */}
        <Match when={props.provider === "kubernetes"}>
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ width: `${px()}px`, height: `${px()}px` }}
            fill="none"
            stroke="#326CE5"
            stroke-width="1.7"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <polygon points="12 2.6 19.6 6.4 21.4 14.6 16.2 21 7.8 21 2.6 14.6 4.4 6.4 12 2.6" />
            <circle cx="12" cy="12" r="2.7" />
            <path d="M12 5.4v3.9M17.3 9l-3.2 1.8M16.6 16.5l-2.7-2.6M7.4 16.5l2.7-2.6M6.7 9l3.2 1.8" />
          </svg>
        </Match>

        {/* Cloudflare — crisp warm-orange geometric cloud */}
        <Match when={props.provider === "cloudflare"}>
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ width: `${px()}px`, height: `${px()}px` }}
            fill="none"
            stroke="none"
          >
            <path
              d="M17.2 17.5H6.8a3.6 3.6 0 0 1-.4-7.18 5.2 5.2 0 0 1 9.8-1.45A3.9 3.9 0 0 1 17.2 17.5Z"
              fill="#F38020"
            />
            <path
              d="M17.8 11.2a3.3 3.3 0 0 1 2.7 3.25A3.05 3.05 0 0 1 17.4 17.5h-2.2"
              fill="#FBAD41"
            />
          </svg>
        </Match>

        {/* Google Cloud — crisp multi-tone cloud hexagon */}
        <Match when={props.provider === "gcp"}>
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ width: `${px()}px`, height: `${px()}px` }}
            fill="none"
            stroke-width="2.1"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M7.5 17.5h9.4a3.6 3.6 0 0 0 .8-7.1" stroke="#4285F4" />
            <path d="M17.7 10.4A5.4 5.4 0 0 0 7.7 8.2" stroke="#EA4335" />
            <path d="M7.7 8.2a4.3 4.3 0 0 0-3.2 4.2 4.3 4.3 0 0 0 3 5.1" stroke="#FBBC05" />
            <path d="M7.5 17.5h5.2" stroke="#34A853" />
          </svg>
        </Match>

        {/* Azure — crisp geometric folded A prism */}
        <Match when={props.provider === "azure"}>
          <svg
            viewBox="0 0 24 24"
            aria-hidden="true"
            style={{ width: `${px()}px`, height: `${px()}px` }}
            fill="none"
            stroke="none"
          >
            <path d="M10.4 4.2L4.2 18.8h4.5l4.4-9.8-2.7-4.8Z" fill="#0078D4" />
            <path d="M11.6 4.2l8.2 14.6h-5l-4.9-8.8 1.7-5.8Z" fill="#50A6F5" />
            <path d="M8.7 18.8h11.1l-2.6-3.4H10.5l-1.8 3.4Z" fill="#005A9E" />
          </svg>
        </Match>
      </Switch>
    </span>
  );
}
