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
  | "ticket"
  | "arrow-left"
  | "arrow-up-right"
  | "chevron-up"
  | "expand-window"
  | "dock-window"
  | "bold"
  | "italic"
  | "strike"
  | "code"
  | "list-bullet"
  | "list-numbered"
  | "list-check"
  | "quote"
  | "table"
  | "divider"
  | "image"
  | "check-square"
  | "minus-circle"
  | "alert-circle"
  | "callout"
  | "toggle"
  | "grip"
  | "monitor"
  | "sun"
  | "moon";

export function Icon(props: { name: IconName }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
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
          <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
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
          <circle cx="6" cy="12" r="1.5" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
          <circle cx="18" cy="12" r="1.5" fill="currentColor" stroke="none" />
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
          <rect x="5" y="4" width="14" height="16" rx="2" />
          <path d="M8 8h8M8 12h8M8 16h5" />
        </Match>
        <Match when={props.name === "arrow-left"}>
          <path d="M19 12H5m6-6-6 6 6 6" />
        </Match>
        <Match when={props.name === "arrow-up-right"}>
          <path d="M7 17 17 7M9 7h8v8" />
        </Match>
        <Match when={props.name === "chevron-up"}>
          <path d="m6 15 6-6 6 6" />
        </Match>
        <Match when={props.name === "expand-window"}>
          <path d="M14 4h6v6m0-6-7 7M10 20H4v-6m0 6 7-7" />
        </Match>
        <Match when={props.name === "dock-window"}>
          <path d="M20 10h-6V4m0 6 7-7M4 14h6v6m0-6-7 7" />
        </Match>
        <Match when={props.name === "bold"}>
          <path d="M6 4h6a4 4 0 0 1 0 8H6V4Zm0 8h7a4 4 0 0 1 0 8H6v-8Z" />
        </Match>
        <Match when={props.name === "italic"}>
          <path d="M10 4h8M6 20h8M15 4l-6 16" />
        </Match>
        <Match when={props.name === "strike"}>
          <path d="M4 12h16M16.5 7.5C15.8 5.5 14 4.5 11.8 4.5c-2.5 0-4.3 1.3-4.3 3.2 0 1.4.9 2.4 2.6 3M7.8 16c.7 2 2.5 3.5 5 3.5 2.7 0 4.5-1.5 4.5-3.6 0-.7-.2-1.3-.7-1.9" />
        </Match>
        <Match when={props.name === "code"}>
          <path d="m8 7-5 5 5 5m8-10 5 5-5 5" />
        </Match>
        <Match when={props.name === "list-bullet"}>
          <path d="M9 6h11M9 12h11M9 18h11" />
          <circle cx="4.5" cy="6" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="4.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="4.5" cy="18" r="1.2" fill="currentColor" stroke="none" />
        </Match>
        <Match when={props.name === "list-numbered"}>
          <path d="M10 6h10M10 12h10M10 18h10M4 5h1.5v4M4 9h3M4 13.5c0-1 .7-1.5 1.5-1.5s1.5.5 1.5 1.3c0 .7-.5 1.2-1.5 1.8L4 16h3" />
        </Match>
        <Match when={props.name === "list-check"}>
          <rect x="3.5" y="4.5" width="5" height="5" rx="1" />
          <rect x="3.5" y="14.5" width="5" height="5" rx="1" />
          <path d="m4.8 7 1 1 1.7-1.8M11.5 7h9M11.5 17h9" />
        </Match>
        <Match when={props.name === "quote"}>
          <path d="M5 6v12M10 8h9M10 12h7M10 16h8" />
        </Match>
        <Match when={props.name === "table"}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
          <path d="M3.5 9.5h17M3.5 14.5h17M9.5 9.5v10M15 9.5v10" />
        </Match>
        <Match when={props.name === "divider"}>
          <path d="M3.5 12h17" />
        </Match>
        <Match when={props.name === "image"}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="m20.5 16-4.5-4.5-6.5 6.5" />
        </Match>
        <Match when={props.name === "check-square"}>
          <rect x="3.5" y="3.5" width="17" height="17" rx="3" />
          <path d="m8 12.2 2.8 2.8L16.5 9" />
        </Match>
        <Match when={props.name === "minus-circle"}>
          <circle cx="12" cy="12" r="9" />
          <path d="M8 12h8" />
        </Match>
        <Match when={props.name === "alert-circle"}>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 8v4.5m0 3.5h.01" />
        </Match>
        <Match when={props.name === "callout"}>
          <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
          <path d="M8 9.5h8M8 14h6" />
        </Match>
        <Match when={props.name === "toggle"}>
          <path d="m9 7 6 5-6 5V7Z" />
        </Match>
        <Match when={props.name === "grip"}>
          <circle cx="9" cy="6.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="6.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="9" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="9" cy="17.5" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="15" cy="17.5" r="1.2" fill="currentColor" stroke="none" />
        </Match>
        <Match when={props.name === "monitor"}>
          <rect x="3" y="4" width="18" height="12" rx="2" />
          <path d="M8 20h8M12 16v4" />
        </Match>
        <Match when={props.name === "sun"}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 3v2m0 14v2M5.64 5.64l1.41 1.41m9.9 9.9 1.41 1.41M3 12h2m14 0h2M5.64 18.36l1.41-1.41m9.9-9.9 1.41-1.41" />
        </Match>
        <Match when={props.name === "moon"}>
          <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
        </Match>
      </Switch>
    </svg>
  );
}
