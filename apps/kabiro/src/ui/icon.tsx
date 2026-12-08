import { Match, Switch } from "solid-js";

export type IconName =
  | "agent"
  | "agent-panel"
  | "agents"
  | "attachment"
  | "file"
  | "folder"
  | "plus"
  | "info"
  | "chevron"
  | "close"
  | "external"
  | "epic"
  | "history"
  | "link"
  | "trash"
  | "check"
  | "comment"
  | "home"
  | "ide"
  | "inbox"
  | "mail"
  | "mail-open"
  | "archive"
  | "unarchive"
  | "refresh"
  | "knowledge"
  | "mic"
  | "more"
  | "play"
  | "pause"
  | "skip-back"
  | "skip-forward"
  | "fullscreen"
  | "send"
  | "preview"
  | "release"
  | "settings"
  | "signal"
  | "cloud"
  | "system"
  | "search"
  | "stop"
  | "ticket";

export function Icon(props: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <Switch>
        <Match when={props.name === "folder"}>
          <path d="M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7Z" />
        </Match>
        <Match when={props.name === "plus"}>
          <path d="M12 5v14M5 12h14" />
        </Match>
        <Match when={props.name === "info"}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 11v6m0-10h.01" />
        </Match>
        <Match when={props.name === "attachment"}>
          <path d="m8 12 7-7a3.5 3.5 0 0 1 5 5L10 20a5 5 0 0 1-7-7L13 3m-5 9 7-7m-9 9a2 2 0 0 0 3 3l9-9" />
        </Match>
        <Match when={props.name === "file"}>
          <path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8l-5-5Zm0 0v5h5M8 13h8M8 17h5" />
        </Match>
        <Match when={props.name === "epic"}>
          <path d="m12 3-9 5 9 5 9-5-9-5ZM3 12l9 5 9-5M3 16l9 5 9-5" />
        </Match>
        <Match when={props.name === "history"}>
          <circle cx="12" cy="12" r="8" />
          <path d="M12 7v5l3 2" />
        </Match>
        <Match when={props.name === "link"}>
          <path d="m10 14 4-4m-6 5-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 3 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" />
        </Match>
        <Match when={props.name === "trash"}>
          <path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" />
        </Match>
        <Match when={props.name === "check"}>
          <path d="m5 12 4 4L19 6" />
        </Match>
        <Match when={props.name === "comment"}>
          <path d="M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z" />
          <path d="M7 9h10M7 13h6" />
        </Match>
        <Match when={props.name === "agent"}>
          <path d="M12 3.5 14 10l6.5 2-6.5 2-2 6.5-2-6.5-6.5-2 6.5-2 2-6.5Z" />
        </Match>
        <Match when={props.name === "agent-panel"}>
          <rect x="3.5" y="4" width="17" height="16" rx="2.5" />
          <path d="M9 4v16m7-11-3 3 3 3" />
        </Match>
        <Match when={props.name === "agents"}>
          <path d="M12 7V4H9" />
          <rect x="4" y="7" width="16" height="12" rx="3" />
          <path d="M2 13h2m16 0h2M9.5 12.5v1.5m5-1.5v1.5" />
        </Match>
        <Match when={props.name === "system"}>
          <path d="m12 3-8.5 4.7L12 12.4l8.5-4.7L12 3Z" />
          <path d="m3.5 12.2 8.5 4.7 8.5-4.7" />
          <path d="m3.5 16.5 8.5 4.7 8.5-4.7" />
        </Match>
        <Match when={props.name === "release"}>
          <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3Z" />
          <path d="M12 12 4 7.5M12 12l8-4.5M12 12v9" />
        </Match>
        <Match when={props.name === "signal"}>
          <path d="M3 12h4l2.5-6.5L14 18.5 16.5 12H21" />
        </Match>
        <Match when={props.name === "cloud"}>
          <path d="M7 18h10a4 4 0 0 0 .8-7.9A5.5 5.5 0 0 0 7.2 8.6 3.5 3.5 0 0 0 7 18Z" />
        </Match>
        <Match when={props.name === "chevron"}>
          <path d="m8 10 4 4 4-4" />
        </Match>
        <Match when={props.name === "close"}>
          <path d="m7 7 10 10M17 7 7 17" />
        </Match>
        <Match when={props.name === "external"}>
          <path d="M14 5h5v5M19 5l-8 8M18 13v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
        </Match>
        <Match when={props.name === "home"}>
          <path d="m4 11 8-7 8 7M6.5 9.5V20h11V9.5M10 20v-6h4v6" />
        </Match>
        <Match when={props.name === "ide"}>
          <path d="m8.5 8-4 4 4 4M15.5 8l4 4-4 4M13.5 5l-3 14" />
        </Match>
        <Match when={props.name === "inbox"}>
          <path d="M5 5h14l2 9v5H3v-5l2-9Z" />
          <path d="M3 14h5l1.5 2h5L16 14h5" />
        </Match>
        <Match when={props.name === "mail"}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="m3 7 9 6 9-6" />
        </Match>
        <Match when={props.name === "mail-open"}>
          <path d="m3 10 9-7 9 7v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-9Zm0 0 9 6 9-6M3 20l6-6m6 0 6 6" />
        </Match>
        <Match when={props.name === "archive"}>
          <path d="M4 9h16v11H4V9Zm-1-5h18v5H3V4Zm6 9h6" />
        </Match>
        <Match when={props.name === "unarchive"}>
          <path d="M4 13v7h16v-7M3 10h5m8 0h5M12 15V3m-4 4 4-4 4 4" />
        </Match>
        <Match when={props.name === "refresh"}>
          <path d="M20 9a8 8 0 0 0-14-3L3 9m0-6v6h6M4 15a8 8 0 0 0 14 3l3-3m0 6v-6h-6" />
        </Match>
        <Match when={props.name === "knowledge"}>
          <path d="M4.5 5.5A3.5 3.5 0 0 1 8 2h4v18H8a3.5 3.5 0 0 0-3.5 2V5.5Z" />
          <path d="M19.5 5.5A3.5 3.5 0 0 0 16 2h-4v18h4a3.5 3.5 0 0 1 3.5 2V5.5Z" />
        </Match>
        <Match when={props.name === "mic"}>
          <rect x="9" y="3" width="6" height="11" rx="3" />
          <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3m-3 0h6" />
        </Match>
        <Match when={props.name === "more"}>
          <circle cx="5" cy="12" r="1" />
          <circle cx="12" cy="12" r="1" />
          <circle cx="19" cy="12" r="1" />
        </Match>
        <Match when={props.name === "play"}>
          <path d="m9 7 8 5-8 5V7Z" />
        </Match>
        <Match when={props.name === "pause"}>
          <path d="M9 6v12M15 6v12" />
        </Match>
        <Match when={props.name === "skip-back"}>
          <path d="M5 6v12m13-12-9 6 9 6V6Z" />
        </Match>
        <Match when={props.name === "skip-forward"}>
          <path d="M19 6v12M6 6l9 6-9 6V6Z" />
        </Match>
        <Match when={props.name === "fullscreen"}>
          <path d="M8 4H4v4m12-4h4v4M4 16v4h4m12-4v4h-4" />
        </Match>
        <Match when={props.name === "send"}>
          <path d="M12 19V5m-6 6 6-6 6 6" />
        </Match>
        <Match when={props.name === "preview"}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="M3 9h18M7 7h.01M10 7h.01" />
        </Match>
        <Match when={props.name === "settings"}>
          <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
          <circle cx="16" cy="7" r="2" />
          <circle cx="8" cy="17" r="2" />
        </Match>
        <Match when={props.name === "search"}>
          <circle cx="10.5" cy="10.5" r="6" />
          <path d="m15 15 5 5" />
        </Match>
        <Match when={props.name === "stop"}>
          <rect x="7" y="7" width="10" height="10" rx="1" />
        </Match>
        <Match when={props.name === "ticket"}>
          <path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" />
        </Match>
      </Switch>
    </svg>
  );
}
