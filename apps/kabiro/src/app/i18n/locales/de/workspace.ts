import type { MatchingTranslations } from "../../types";
import type { workspaceEn } from "../en/workspace";

export const workspaceDe: MatchingTranslations<typeof workspaceEn> = {
  // Developer IDE Workspace
  ideTitle: "Kabiro IDE",
  ideOpeningYourWorkspace: "Dein Workspace wird geöffnet…",
  ideOpeningWorkspace: "Workspace wird geöffnet…",
  ideWaitInStep: "{{ detail }}, {{ elapsed }} in diesem Schritt.",
  idePausedNotice:
    "Deine Dateien und ungespeicherten Änderungen sind sicher. Beim Öffnen einer Datei wird der Workspace aufgeweckt, ohne den Coding-Agent zu starten.",
  idePreparingEditor: "Editor wird vorbereitet…",
  ideEditorStillOpening: "Der Editor öffnet noch. Du kannst kurz warten oder neu verbinden.",
  ideOpeningEditor: "Editor wird geöffnet…",
  ideReconnectingShort: "Verbindung wird wiederhergestellt…",

  // Local Coding Agent (MCP)
  localAgentTitle: "Lokalen Agent verbinden",
  localAgentPromptLabel: "Prompt für deinen Coding-Agent",
  localAgentCopyPrompt: "Prompt kopieren",
  localAgentMcpUrlLabel: "MCP-Server-URL",
  localAgentMcpHint:
    "Füge diese URL in den MCP-Einstellungen deines Coding-Agents hinzu und melde dich per Kabiro-OAuth an. Keine CLI nötig.",
  localAgentSshLabel: "Remote-SSH",
  localAgentCopySsh: "SSH kopieren",
  localAgentSshHint:
    "Verbinde dich im Terminal oder Remote-SSH-Editor mit einem öffentlichen SSH-Schlüssel aus Profil & Sicherheit.",

  // Agent Configuration Blockers
  agentConfigCheckError:
    "Die Agent-Konfiguration konnte nicht geprüft werden. Versuche es erneut oder prüfe die Einstellungen.",
  agentProviderNotConfigured:
    "Kein Modell-Anbieter eingerichtet. Bitte einen Administrator, die Zugangsdaten zu hinterlegen.",
  agentDefaultModelNotPermitted:
    "Das Standardmodell ist nicht freigegeben. Bitte eine Projektleitung, das Standardmodell oder die erlaubten Modelle anzupassen.",
  agentAssignedSkillUnavailable:
    "Ein zugewiesener Skill ist nicht verfügbar. Bitte eine Projektleitung, ihn wieder freizugeben oder auszutauschen.",
  agentOpenSettings: "Einstellungen öffnen",
  agentTurnStaleTicketNotice:
    "Das Ticket wurde inzwischen geändert. Sende eine neue Nachricht, um mit dem aktuellen Stand weiterzumachen.",
  agentTurnStoppedNotice:
    "Antwort gestoppt. Sende eine neue Nachricht, sobald du weitermachen möchtest.",
  agentTurnUncertainNotice:
    "Es konnte nicht bestätigt werden, ob diese Antwort abgeschlossen wurde. Sende eine neue Nachricht für einen neuen Versuch.",
  agentTurnFailedNotice:
    "Der Assistent konnte diese Antwort nicht abschließen. Sende eine neue Nachricht für einen neuen Versuch.",

  // Runtime Preview Workspace
  runtimeNoPreview: "Für dieses Projekt ist noch keine Vorschau geöffnet.",
  runtimeReconnecting: "Verbindung unterbrochen. Verbindung zum Workspace wird wiederhergestellt…",
  runtimeMainPreviewFailed: "Die Live-App-Vorschau konnte nicht gestartet werden.",
  runtimeWaitingForWorkspace:
    "Wartet auf freie Compute-Kapazität — startet automatisch, sobald ein Platz frei wird.",
  runtimeOpeningWorkspace: "Workspace wird geöffnet…",
  runtimeStartingPreview: "Vorschau wird gestartet…",
  runtimeStartingFor:
    "Startet seit {{ elapsed }}. Die Vorschau öffnet sich, sobald die App antwortet.",
  runtimeResumingFor:
    "Wacht seit {{ elapsed }} auf. Die Vorschau öffnet sich, sobald die App antwortet.",
  runtimeMainPreviewUnconfirmed: "Der Start der Live-App-Vorschau konnte nicht bestätigt werden.",
  runtimeStartingMainPreview: "Live-App-Vorschau wird gestartet…",
  runtimePreviewNavAria: "Vorschau-Navigation",
  runtimeForward: "Vorwärts",
  runtimeReloadPreview: "Vorschau neu laden",
  runtimePreviewPathAria: "Vorschau-Pfad",
  runtimeOpenIdeLogsTitle: "IDE öffnen und Service-Logs ansehen",
  runtimeStartingShort: "Startet…",
  runtimeLogsShort: "Logs",
  runtimeViewportSizeAria: "Ansichtsgröße",
  runtimeViewportDesktopAria: "Desktop-Ansicht",
  runtimeViewportDesktopTitle: "Desktop (100 %)",
  runtimeViewportTabletAria: "Tablet-Ansicht",
  runtimeViewportTabletTitle: "Tablet (768 px)",
  runtimeViewportMobileAria: "Mobil-Ansicht",
  runtimeViewportMobileTitle: "Mobil (390 px)",
  runtimeKabiroPreview: "Vorschau",
  runtimeViewLogs: "Logs ansehen",
  runtimePreviewConnectionAria: "Vorschau-Verbindung",
  runtimePreviewUnreachable: "Vorschau ist nicht erreichbar. Verbindung wird wiederhergestellt…",
  runtimeTryingFor: "Versuche seit {{ elapsed }}…",
  runtimeWaitingFor: "Wartet seit {{ elapsed }}…",
  runtimeReloadView: "Ansicht neu laden",
  runtimeViewLogsInIde: "Logs in der IDE ansehen",
  previewAppOnPort: "der App auf Port {{ port }}",
  previewAppGeneric: "der App",
  previewProcessNotRunning: "Der App-Prozess läuft nicht.",
  previewProcessExited: "Der App-Prozess wurde mit Code {{ code }} beendet.",
  previewStillStarting: "Die Umgebung startet noch.",
  previewNoAnswer:
    "Noch keine Antwort von {{ app }}. Sie startet möglicherweise noch oder der Health-Check schlägt fehl.",
  previewRefused: "Vorschau nicht erreichbar. Lade die Ansicht neu oder öffne sie erneut.",
  previewCouldNotOpen: "Vorschau konnte nicht geöffnet werden.",
  previewRestoreUnknownDetail:
    "Wir konnten nicht bestätigen, ob die pausierte Vorschau aufgewacht ist, und haben sie unverändert gelassen. Deine Dateien sind sicher.",
  previewReloadCrashDetail:
    "Lade die Ansicht gleich neu. Die Live-App startet automatisch neu — im persönlichen Workspace kannst du sie in der IDE neu starten.",
  previewReloadRetryDetail: "Versuche es mit „Ansicht neu laden“ erneut.",
  previewStartingHeadline: "Vorschau wird gestartet…",
  previewStartingDetail: "Die Vorschau öffnet sich automatisch, sobald die App antwortet.",
  previewResumingHeadline: "Vorschau wacht auf…",
  previewWaitingPort: "Wartet auf die App auf Port {{ port }}…",
  previewWaitingGeneric: "Wartet auf die App…",
  previewDelayedPort: "Die App auf Port {{ port }} antwortet noch nicht. Du kannst weiter warten.",
  previewDelayedGeneric: "Die Vorschau braucht etwas länger als üblich. Du kannst weiter warten.",
  previewDelayedDetail: "Wartet weiter — lade die Ansicht neu, um es erneut zu versuchen.",
  previewOpeningHeadline: "Vorschau wird geöffnet…",
  previewEnvRunningWaiting: "Umgebung läuft. Wartet auf eine Antwort der App…",
  previewAppHttpNotice:
    "Die App{{ portSuffix }} hat HTTP {{ status }} zurückgegeben. Prüfe die Logs oder starte sie in der IDE neu.",
  reviewContextImageFailed:
    "Das Kontextbild konnte nicht gespeichert werden. Der Verweis in der Vorschau bleibt erhalten.",

  // Change Guide
  guideBadgeCiAndReviewPassed: "CI & Review bestanden",
  guideBadgeAutoReviewFailed: "Auto-Review fehlgeschlagen",
  guideBadgeAutoReviewStopped: "Auto-Review gestoppt",
  guideBadgeChangesRequested: "Änderungen angefordert",
  guideBadgeCiPassedManualCheck: "CI bestanden · Manuell prüfen",
  guideBadgeRunningAutoReview: "Auto-Review läuft…",
  guideBadgeCiPassed: "CI bestanden",
  guideBadgeCiFailed: "CI fehlgeschlagen",
  guideBadgeRunningCi: "CI läuft…",
  guideBadgeReviewPassed: "Review bestanden",
  guideBadgeInProgress: "In Arbeit",
  guideAria: "Prüfungen und Kriterien",
  guideCriteriaVerified: "{{ passed }}/{{ total }} Kriterien geprüft",
  guideUiChecked: "UI geprüft",
  guideScopeTip: "Kern-Dateien getrennt von Tests und generierten Dateien",
  guideCoreFilesCount: "{{ count }} Kern",
  guideTestAndGeneratedCount: "{{ count }} Test & generiert",
  guideOpenCiLogsTip: "CI-Logs öffnen",
  guideOpenPullRequestTip: "Pull Request in Git öffnen",
  guidePullRequest: "Pull Request",
  guidePullRequestNumber: "PR #{{ number }}",
  guideEvidence: "Details",
  guideFindingsHeading: "Hinweise ({{ count }})",
  guideFilterFindingsAria: "Hinweise filtern",
  guideFilterBlocking: "Blockierend ({{ count }})",
  guideFilterAdvisory: "Hinweis ({{ count }})",
  guideFilterCore: "Kerndateien",
  guideSeverityBlocking: "Blockierend",
  guideSeverityAdvisory: "Hinweis",
  guideCheckLabel: "Prüfung:",

  // Review Composer
  reviewComposerAria: "Review-Feedback geben",
  reviewComposerCancelAria: "Feedback abbrechen",
  reviewComposerCommentLabel: "Review-Kommentar",
  reviewComposerGeneralPlaceholder: "Allgemeines Feedback schreiben…",
  reviewComposerCommentPlaceholder: "Kommentar schreiben…",
  reviewComposerSavingAria: "Feedback wird gespeichert",
  reviewComposerPostAria: "Kommentar senden",
  reviewComposerPostTitle: "Kommentar senden (Enter)",
  reviewComposerPost: "Senden",
  reviewFrameAltReconstructed: "Rekonstruktion des ausgewählten Elements",
  reviewFrameAltCaptured: "Erfasster QA-Frame",
  reviewFrameAltOriginal: "Ursprünglicher Review-Frame",

  // Review Feedback Item
  feedbackStatusReadyToRecheck: "Bereit zur Nachprüfung",
  feedbackStatusRevisionRunning: "Wird überarbeitet",
  feedbackStatusRevisionSent: "Zur Überarbeitung gesendet",
  feedbackStatusRevisionRetry: "Erneut anfordern",
  feedbackAriaCommentBy: "Kommentar von {{ author }}",
  feedbackAriaThreadBy: "Thread von {{ author }}",
  feedbackTimeTitlePrevious: "{{ time }} · Früherer Stand {{ sha }}",
  feedbackTimeTitleCurrent: "{{ time }} · Stand {{ sha }}",
  feedbackVideoTime: "Video · {{ time }}",
  feedbackViewSavedFrameAria: "Gespeichertes Bild ansehen",
  feedbackContextReconstructed: "Element-Kontext",
  feedbackContextSaved: "Gespeicherter Kontext",
  feedbackSavedQaFrame: "Gespeichertes QA-Bild",
  feedbackLivePreview: "Live-Vorschau",
  feedbackLivePreviewElement: "Live-Vorschau · {{ element }}",
  feedbackCloseContext: "Kontext schließen",
  feedbackEarlierCommit: "Früherer Commit · {{ sha }}",
  feedbackCurrentCommit: "Commit · {{ sha }}",
  feedbackNoContextImage: "Kein Bild gespeichert. Seite und Element-Verweis bleiben erhalten.",
  feedbackCapturedLivePreviewNote:
    "Aus der Live-Vorschau aufgenommen (kann noch nicht übernommene Änderungen enthalten).",
  feedbackApproximateSnapshotNote:
    "Ungefähre Vorschau des Elements — kann leicht von der Live-Seite abweichen.",
  feedbackEarlierReplyOne: "{{ count }} frühere Antwort",
  feedbackEarlierReplyOther: "{{ count }} frühere Antworten",
  feedbackReply: "Antworten",
  feedbackReopen: "Wieder öffnen",
  feedbackResolve: "✓ Erledigen",
  feedbackNeedsChanges: "Änderungen nötig",
  feedbackReplyToAria: "Antwort an {{ author }}",
  feedbackReplyToPlaceholder: "Antwort an {{ author }}…",

  // Review Panel, Body, Sections, Player, Preview, Recording
  reviewLoading: "Review wird geladen… Feedback ist gleich verfügbar.",
  reviewUnavailableReload:
    "Review ist gerade nicht verfügbar. Lade das Review neu, um Feedback zu geben.",
  reviewReload: "Review neu laden",
  reviewStageModeAria: "QA-Ansicht",
  reviewStageRecording: "Aufnahme",
  reviewStageExitFullscreenAria: "Vollbild beenden",
  reviewStageFullscreenAria: "QA-Ansicht im Vollbild",
  reviewStageExitFullscreenTitle: "Vollbild beenden (Esc)",
  reviewStageFullscreen: "Vollbild",
  reviewStageExit: "Beenden",
  reviewFeedbackCtaTip:
    "Direkt im Video oder in der Vorschau kommentieren und per KI ändern lassen",
  reviewStageCommentCueRecording: "Auf Video klicken zum Kommentieren · KI setzt Änderungen um",
  reviewStageCommentCuePreview: "In Vorschau kommentieren · KI setzt Änderungen um",
  reviewInlineGeneralPlaceholder:
    "Feedback schreiben oder KI-Änderung anfordern… (Enter zum Senden)",
  reviewCommentOnPreviewHeading: "Vorschau kommentieren",
  reviewNoOpenThreads: "Keine offenen Threads",
  reviewOpenThreadsBlockOne: "{{ count }} offener Thread blockiert die Veröffentlichung",
  reviewOpenThreadsBlockOther: "{{ count }} offene Threads blockieren die Veröffentlichung",
  reviewOpenLivePreview: "Live-Vorschau öffnen",
  reviewReloadBeforeFeedback: "Lade das Review neu, bevor du Feedback gibst.",
  reviewWaitBeforeFeedback: "Warte kurz, bis das Review geladen ist.",
  reviewFeedbackUnavailable: "Dieses Feedback ist nicht mehr verfügbar.",
  reviewNoFeedbackYet:
    "Noch kein Feedback. Schreibe eine allgemeine Notiz oder kommentiere direkt in der Aufnahme oder Live-Vorschau.",
  reviewResolvedCount: "Erledigt ({{ count }})",
  reviewLoadFailed:
    "Review konnte nicht geladen werden. Lade es neu, um es noch einmal zu versuchen.",
  reviewReadOnly: "Dieses Review ist schreibgeschützt.",
  reviewSectionAria: "Visuelles Review",
  reviewSaveFailedRetry:
    "Review konnte nicht gespeichert werden. Versuche denselben Vorgang erneut.",
  reviewFeedbackSavedNotice: "Gespeichert. Es wurde noch keine Agent-Arbeit gestartet.",
  reviewRevisionRequestedNotice:
    "Änderungen angefordert. Die Threads bleiben für deine Nachprüfung offen.",
  reviewSavedRefreshFailed:
    "Gespeichert, aber das aktuelle Review konnte nicht geladen werden. Lade das Review neu.",
  reviewFrameSaveFailed:
    "Der ursprüngliche Frame konnte nicht gespeichert werden. Dein Kommentar bleibt erhalten.",
  playerTimelineAria: "QA-Zeitleiste",
  playerTimelineValue: "{{ current }} von {{ total }}",
  playerFeedbackMarkerAria: "QA-Feedback {{ index }} bei {{ time }}",
  playerFeedbackMarkerTitle: "{{ time }} · {{ body }}",
  playerControlsLegend: "Wiedergabe-Steuerung",
  playerPlayAria: "QA-Aufnahme abspielen",
  playerPauseAria: "QA-Aufnahme pausieren",
  playerPlay: "Abspielen",
  playerPrevScenario: "Vorheriges Szenario",
  playerNextScenario: "Nächstes Szenario",
  playerExitFullScreen: "Vollbild beenden",
  playerFullScreen: "Vollbild",
  previewSelectionUnavailable:
    "Für diese App ist die Elementauswahl nicht aktiv. Allgemeines Feedback kannst du trotzdem direkt hier hinterlassen.",
  previewFinishDraftFirst:
    "Schließe dein aktuelles Feedback erst ab oder brich es ab. Dein Entwurf bleibt erhalten.",
  previewFeedbackInTicket: "Feedback im Ticket",
  previewDoneCommenting: "Kommentieren beenden",
  previewContinueFeedback: "Feedback fortsetzen",
  previewHintSelecting:
    "Fahre über ein Element und klicke. Tab und Enter funktionieren ebenfalls, Esc beendet den Modus.",
  previewHintOpening: "Kommentarmodus wird geöffnet…",
  previewFeedbackAria: "Vorschau-Feedback",
  previewCloseFeedback: "Feedback schließen",
  recordingCheckFlowManually: "Prüfe diesen Ablauf direkt in der Live-Vorschau.",
  recordingOpenFeedbackAria: "QA-Feedback {{ index }} öffnen",
  recordingComment: "Kommentieren",
  recordingChoosePointAria: "Punkt auf dem pausierten QA-Frame wählen",
  recordingClickToPin: "Klicke auf eine beliebige Stelle im Bild, um einen Kommentar anzuheften",
  recordingChaptersAria: "QA-Kapitel",
  recordingScenarioStatusPassed: "Bestanden",
  recordingScenarioStatusInProgress: "In Bearbeitung",
  recordingCheckManually: "Manuell prüfen",
  recordingFailedPrefix: "Fehlgeschlagen:",
  recordingCheckManuallyPrefix: "Manuell prüfen:",
  recordingPlaybackFailed:
    "Wiedergabe konnte nicht gestartet werden. Drücke auf Abspielen, um es erneut zu versuchen.",
  recordingFullscreenUnavailable:
    "Vollbild ist nicht verfügbar. Du kannst die Aufnahme trotzdem hier prüfen.",
  recordingTitle: "QA-Aufnahme",
  recordingAvailabilityNote: "Die Videoverfügbarkeit ändert das QA-Ergebnis nicht.",
  recordingCaptionsLabel: "QA-Szenariobeschreibungen",
  recordingUnsupported: "Dein Browser kann diese QA-Aufnahme nicht abspielen.",
  recordingVideoFailed:
    "Das QA-Video konnte nicht geladen werden. Gespeicherte Frames und Feedback bleiben verfügbar.",
  recordingRetryVideo: "Video neu laden",
  recordingEmptyDeleted:
    "Dieses QA-Video wurde entfernt. Ursprüngliche Kommentar-Frames und Feedback bleiben erhalten.",
  recordingEmptyCapturing:
    "Aktueller QA-Ablauf wird aufgezeichnet. Das Video ist nach Abschluss verfügbar.",
  recordingEmptyUnavailable:
    "QA-Aufnahme nicht verfügbar. Die Videoverfügbarkeit ändert das QA-Ergebnis nicht.",
  recordingEmptyNone: "Noch keine vollständige QA-Aufnahme vorhanden.",
  recordingFrameNotLoaded:
    "Dieser Frame wurde nicht geladen. Springe erneut an die Stelle, bevor du kommentierst.",
  recordingWaitForVideo: "Warte, bis das Video geladen ist, bevor du kommentierst.",
  recordingChanged:
    "Die QA-Aufnahme hat sich geändert. Wähle einen Frame aus der aktuellen Aufnahme.",
  recordingLiveScenarioRunning: "QA läuft: {{ title }}",
  vncInteractiveDesktopAria: "Interaktive Remote-Desktop-Vorschau",
  vncInteractiveConnected: "Remote-Desktop verbunden",
  vncStartingDesktop: "Virtueller Desktop wird gestartet…",
  vncConnecting: "Verbindung zum virtuellen Desktop wird hergestellt…",
  vncDisconnected: "Remote-Desktop getrennt",
  vncConnectionUnavailable: "Verbindung zum virtuellen Desktop nicht verfügbar.",
  vncConnectionEnded: "Sitzung des virtuellen Desktops beendet.",
  vncFrameUnavailable: "Warte, bis der Desktop-Frame geladen ist, bevor du kommentierst.",
  vncReconnect: "Neu verbinden",
  runtimeRemoteDesktop: "Remote-Desktop",
  runtimeOpenRemoteDesktop: "Remote-Desktop öffnen",
  runtimeRemoteDesktopActive: "Browser-Ansicht",
  runtimeRemoteDesktopTitle:
    "Zwischen eingebetteter Browser-Vorschau und interaktivem Remote-Desktop (VNC) wechseln",

  ideSourceStopped:
    "Workspace-Dateien sind gestoppt. Öffne diesen Workspace erneut, um sie vorzubereiten.",
  ideSourceWaitPaused: "Workspace wird ausgewählt; Dateizugriff kann den Workspace aufwecken",
  ideSourceWaitReady: "Workspace-Dateien werden im Editor geöffnet",
  ideSourceWaitPreparing: "Dateizugriff wird vorbereitet",
  ideSourceWaitChecking: "Dateizugriff wird geprüft",
};
