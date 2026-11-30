import type { MatchingTranslations } from "../../types";
import type { workspaceEn } from "../en/workspace";

export const workspaceDe: MatchingTranslations<typeof workspaceEn> = {
  // Developer IDE Workspace
  ideTitle: "Factory IDE",
  ideRefreshingAccess: "Editor-Zugriff wird automatisch aktualisiert…",
  ideOpeningYourWorkspace: "Dein Workspace wird geöffnet…",
  ideOpeningWorkspace: "Workspace wird geöffnet…",
  ideWaitInStep: "{{ detail }}, {{ elapsed }} in diesem Schritt.",
  idePausedNotice:
    "Deine Dateien und ungespeicherten Änderungen sind sicher. Beim Öffnen einer Datei wird der Workspace aufgeweckt, ohne den Coding-Agent zu starten.",
  ideFileAccessCheck: "Dateizugriffsprüfung",
  ideStartingWorkspace: "Workspace wird gestartet…",
  ideReconnectingEditor: "Editor wird neu verbunden…",
  ideReconnectingFiles: "Workspace-Dateien werden neu verbunden…",

  // Workspace Sharing
  sharingBarLabel: "Workspace-Zusammenarbeit",
  sharingWorkspaceLabel: "Workspace",
  sharingChooseAria: "Geteilten Workspace wählen",
  sharingChoosePlaceholder: "Workspace wählen",
  sharingMyWorkspace: "Mein Workspace",
  sharingOwnersWorkspace: "Workspace von {{ name }}",
  sharingShareWorkspace: "Workspace teilen",
  sharingEnableSharedEditing: "Gemeinsames Bearbeiten aktivieren",
  sharingSubmitSavedCheckout: "Gespeicherten Checkout einreichen",
  sharingActionAvailabilityAria: "Verfügbarkeit der Workspace-Aktionen",
  sharingPersonalWorkspaceEyebrow: "Persönlicher Workspace",
  sharingCloseDialogAria: "Workspace teilen schließen",
  sharingInviteBody:
    "Lade aktuelle Projekt-Entwickler zum Beobachten oder Zusammenarbeiten ein. Ihr teilt denselben Workspace, seine Dateien, Prozesse und native Umgebung.",
  sharingRemoveWarning:
    "Das Entziehen des Zugriffs stoppt keinen Code, der bereits gestartet wurde. Brich einzelne Befehle ab oder pausiere den geteilten Compute separat.",
  sharingNoDevelopers: "Keine weiteren aktuellen Projekt-Entwickler verfügbar.",
  sharingAccessForMember: "Zugriff für {{ name }}",
  sharingPermissionNone: "Kein Zugriff",
  sharingPermissionObserve: "Beobachten",
  sharingPermissionCollaborate: "Zusammenarbeiten",
  sharingAccessUnavailable: "Workspace-Zugriff ist nicht verfügbar",
  sharingCouldNotOpen: "Freigabe konnte nicht geöffnet werden",
  sharingOutcomeUnconfirmed:
    "Das Ergebnis der Freigabe ist unbestätigt. Öffne die Freigabe erneut, um den gespeicherten Stand zu sehen.",
  sharingSubmitConfirm:
    "Gespeicherten gemeinsamen Checkout mit {{ count }} geänderten Dateien zur Verification und unabhängigen Prüfung einreichen? Ungespeicherte Editor-Puffer werden dadurch nicht gespeichert und es wird keine Delivery-Freigabe erteilt.",
  sharingSubmittedSuccess:
    "Gespeicherter Checkout zur Verification und unabhängigen Prüfung eingereicht.",
  sharingSubmittedState:
    "Einreichung als {{ state }} erfasst. Es wurde keine Delivery-Freigabe erteilt.",
  sharingSubmissionUnconfirmed:
    "Das Ergebnis der Einreichung ist unbestätigt. Behalte diese Anfrage-ID und beobachte den Status.",
  sharingShareTip: "Diesen Workspace teilen",
  sharingShareShort: "Teilen",
  sharingShareEditingShort: "Bearbeiten teilen",
  sharingSubmitCheckoutShort: "Checkout einreichen",
  sharingCheckingAccess: "Workspace-Zugriff wird geprüft…",
  sharingEditingStatusUnavailable: "Bearbeitungsstatus nicht verfügbar",
  sharingSharedEditingEnabled: "Gemeinsames Bearbeiten aktiviert",
  sharingPrivateEditing: "Privates Bearbeiten",
  sharingReasonChooseWorkspace: "Wähle einen Workspace, um den Dateizugriff zu prüfen.",
  sharingReasonAccessUnconfirmed:
    "Workspace-Zugriff ist nicht bestätigt. Die Schreibberechtigung hat sich nicht geändert.",
  sharingReasonStopPending: "Agent-Stopp ist unbestätigt. Prüfe den Stopp in diesem Ticket.",
  sharingReasonNeedsHumanWriter:
    "{{ status }}. Gemeinsames Bearbeiten und Einreichen erfordern eine bestätigte menschliche Schreibberechtigung.",
  sharingReasonHandoffUnconfirmed:
    "Die Übergabe der Bearbeitung ist unbestätigt. Die Schreibberechtigung hat sich nicht geändert.",
  sharingReasonTakeOverFirst:
    "Übernimm zuerst die Bearbeitung in diesem Ticket, bevor du gemeinsames Bearbeiten aktivierst oder gespeicherten Quellcode einreichst.",
  sharingReasonFileAccessUnavailable:
    "Dateizugriff ist nicht verfügbar. Behalte deinen Editor-Puffer und wiederhole die Dateizugriffsprüfung.",
  sharingReasonPausedCompute:
    "Der Quellcode liegt in pausiertem Compute. Öffne aktuelle Dateien, um ihn fortzusetzen, bevor du gemeinsames Bearbeiten aktivierst oder einreichst. Deine Editor-Puffer bleiben erhalten.",
  sharingReasonComputeStarting:
    "Compute startet oder wird fortgesetzt. Der Dateizugriff ist noch nicht bereit; behalte deinen Editor-Puffer.",
  sharingReasonFileAccessNotReady:
    "Dateizugriff ist nicht bereit. Der aktuelle Quellcode startet möglicherweise noch oder ist nicht erreichbar; behalte deinen Editor-Puffer.",
  sharingReasonWorkspaceMustRun:
    "Der Ticket-Workspace muss laufen, bevor gespeicherter Quellcode eingereicht werden kann. Das Starten von Compute ist eine separate Aktion.",

  // Automatic Delivery Settings
  deliveryTitle: "Automatische Ticket-Delivery",
  deliveryDescription:
    "Berechtigte Änderungen nach aktueller Verification und Review automatisch ausliefern. Infrastruktur, Migrationen, Upgrades und Richtlinienänderungen erfordern weiterhin menschliche Freigabe.",
  deliveryOnlyManagerDisable:
    "Nur eine Projektleitung kann die automatische Delivery deaktivieren.",
  deliveryNeedsDeveloper:
    "Zum Aktivieren der automatischen Delivery benötigst du Entwickler-Zugriff auf dieses Projekt.",
  deliveryOnlyManagerDeveloper:
    "Nur eine Projektleitung mit Entwickler-Zugriff kann die automatische Delivery aktivieren.",
  deliveryLoadError: "Delivery-Einstellungen konnten nicht geladen werden.",
  deliverySaveUnconfirmed:
    "Delivery-Einstellung ist unbestätigt. Wiederhole dieselbe Entscheidung.",
  deliverySavedPrefix: "Gespeichert.",
  deliveryStatusEnabled: "Automatische Delivery ist für berechtigte Tickets aktiviert.",
  deliveryStatusInactive:
    "Die Delivery-Delegation ist inaktiv. Erneuere sie mit aktueller Berechtigung.",
  deliveryStatusManual: "Jedes Ticket erfordert eine menschliche Delivery-Freigabe.",
  deliveryRevokeDelegation: "Inaktive Delegation widerrufen",
  deliveryDisable: "Automatische Delivery deaktivieren",
  deliveryEnable: "Automatische Delivery aktivieren",
  deliveryReload: "Delivery-Einstellungen neu laden",
  deliveryLoading: "Delivery-Einstellungen werden geladen…",
  deliveryConsentLabel:
    "Ich autorisiere Factory, berechtigte freigegebene Tickets einschließlich neuer Features automatisch unter meiner Projektberechtigung auszuliefern.",
  deliveryConfirm: "Automatische Delivery bestätigen",

  // Agent Configuration Blockers
  agentConfigCheckError:
    "Die Agent-Konfiguration konnte nicht geprüft werden. Versuche es erneut oder öffne die Einstellungen, um den Zugriff zu prüfen.",
  agentProviderNotConfigured:
    "Kein Anbieter konfiguriert. Bitte eine Systemleitung, die Server-Zugangsdaten einzurichten.",
  agentDefaultModelNotPermitted:
    "Das Standardmodell ist nicht zulässig. Bitte eine Leitung, das Rollen-Standardmodell oder die erlaubten Modelle anzupassen.",
  agentAssignedSkillUnavailable:
    "Ein zugewiesener Skill ist nicht verfügbar. Bitte eine Leitung, die Veröffentlichung wiederherzustellen oder die Zuweisung zu ändern.",
  agentOpenSettings: "Einstellungen öffnen",

  // Runtime Preview Workspace
  runtimeOpeningPreview: "Preview wird geöffnet…",
  runtimeNoPreview: "Für dieses Projekt ist noch keine Preview geöffnet.",
  runtimeReconnecting:
    "Verbindung unterbrochen. Verbindung zu demselben Workspace wird wiederhergestellt…",
  runtimeCleanupFailed:
    "Die vorherige Preview wird noch beendet. Warte kurz, bevor du eine neue startest.",
  runtimeMainPreviewFailed: "Main Preview konnte nicht gestartet werden.",
  runtimeWaitingForWorkspace:
    "Wartet auf einen freien Workspace. Die Preview startet automatisch, sobald Kapazität verfügbar ist.",
  runtimeOpeningWorkspace: "Workspace wird geöffnet…",
  runtimeStartingPreview: "Preview wird gestartet…",
  runtimeStartingFor:
    "Startet seit {{ elapsed }}. Factory öffnet die Preview, sobald die App antwortet.",
  runtimeResumingFor:
    "Wird seit {{ elapsed }} fortgesetzt. Factory öffnet die Preview, sobald die App antwortet.",
  runtimeMainPreviewUnconfirmed: "Der Start der Main Preview konnte nicht bestätigt werden.",
  runtimeStartingMainPreview: "Main Preview wird gestartet…",
  runtimePreviewNavAria: "Preview-Navigation",
  runtimeForward: "Vorwärts",
  runtimeReloadPreview: "Preview neu laden",
  runtimePreviewPathAria: "Preview-Pfad",
  runtimeOpenIdeLogsTitle: "IDE öffnen und Service-Logs ansehen",
  runtimeStartingShort: "Startet…",
  runtimeLogsShort: "Logs",
  runtimeViewportSizeAria: "Viewport-Größe",
  runtimeViewportDesktopAria: "Desktop-Viewport",
  runtimeViewportDesktopTitle: "Desktop (100 %)",
  runtimeViewportTabletAria: "Tablet-Viewport",
  runtimeViewportTabletTitle: "Tablet (768 px)",
  runtimeViewportMobileAria: "Mobil-Viewport",
  runtimeViewportMobileTitle: "Mobil (390 px)",
  runtimeFactoryPreview: "Factory Preview",
  runtimeViewLogs: "Logs ansehen",
  runtimePreviewConnectionAria: "Preview-Verbindung",
  runtimePreviewUnreachable: "Preview ist nicht erreichbar. Verbindung wird wiederhergestellt…",
  runtimeTryingFor: "Versucht es seit {{ elapsed }}.",
  runtimeWaitingFor: "Wartet seit {{ elapsed }}.",
  runtimeReloadView: "Ansicht neu laden",
  runtimeViewLogsInIde: "Logs in der IDE ansehen",

  // Writer Status (Shared Editing)
  writerTransferFailed: "Bearbeitung konnte nicht übertragen werden. Prüfe den Status.",
  writerStatusUnavailable:
    "Bearbeitungsstatus nicht verfügbar. Die Schreibberechtigung hat sich nicht geändert.",
  writerCheckingStatus: "Bearbeitungsstatus wird geprüft…",
  writerSharedEditingAria: "Gemeinsames Bearbeiten",
  writerReleaseEditing: "Bearbeitung freigeben",
  writerGiveEditingTo: "Bearbeitung an {{ name }} übergeben",
  writerEditingRequested: "Bearbeitung angefordert",
  writerRequestEditing: "Bearbeitung anfordern",
  writerTakeOverEditing: "Bearbeitung übernehmen",
  writerContinueRelease: "Freigabe fortsetzen",
  writerConfirmIdleTakeover:
    "Es wurden keine aktuellen Änderungen festgestellt. Beim Übernehmen werden die Befehle der bisherigen Person gestoppt. Ungespeicherte Editor-Puffer bleiben lokal erhalten.",
  writerConfirmRelease:
    "Speichere zuerst deine Dateien. Dadurch werden deine Befehle gestoppt und dein Schreibzugriff beendet. Ungespeicherte Editor-Puffer werden nicht übertragen.",
  writerTransferring: "Wird übertragen…",
  writerChanged:
    "Die schreibende Person hat gewechselt. Prüfe den aktuellen Status, bevor du es erneut versuchst.",
  writerStopPending: "Agent-Stopp unbestätigt. Prüfe den Stopp in diesem Ticket.",
  writerYouAreEditing: "Du bearbeitest gerade",
  writerAnotherDeveloper: "Eine andere entwickelnde Person",
  writerHoldsEditingIdle: "{{ name }} hat die Bearbeitung · keine aktuellen Änderungen",
  writerIsEditing: "{{ name }} bearbeitet gerade",
  writerReleasing: "Bearbeitung wird freigegeben · vorherige Befehle werden gestoppt",
  writerTransferringTo: "Bearbeitung wird an {{ name }} übertragen",
  writerHandoffInProgress: "Bearbeitungsübergabe läuft",
  writerAgentOutcomeUnconfirmed: "Agent-Ergebnis unbestätigt",
  writerAgentWorkFailed: "Agent-Arbeit fehlgeschlagen",
  writerAgentWorkSettled: "Agent-Arbeit abgeschlossen",
  writerAgentPreparing: "Agent bereitet vor",
  writerAgentWorking: "Agent arbeitet",
  writerAgentDelegatedBy: "{{ label }} · delegiert von {{ name }}",
  writerAgentRequestedBy: "{{ label }} · angefordert von {{ name }}",
  writerEditingAvailable: "Bearbeitung ist verfügbar",

  // Change Guide
  guideBadgeCiAndReviewPassed: "CI & Review bestanden",
  guideBadgeAutoReviewFailed: "Auto-Review fehlgeschlagen",
  guideBadgeAutoReviewStopped: "Auto-Review gestoppt",
  guideBadgeChangesRequested: "Änderungen angefordert",
  guideBadgeCiPassedManualCheck: "CI bestanden · Manuell prüfen",
  guideBadgeAutoReviewIncomplete: "Auto-Review unvollständig",
  guideBadgeRunningAutoReview: "Auto-Review läuft…",
  guideBadgeCiPassed: "CI bestanden",
  guideBadgeCiFailed: "CI fehlgeschlagen",
  guideBadgeRunningCi: "CI läuft…",
  guideBadgeReviewPassed: "Review bestanden",
  guideBadgeInProgress: "In Bearbeitung",
  guideAria: "Änderungsprüfungen und Kriterien",
  guideCriteriaVerified: "{{ passed }}/{{ total }} Kriterien geprüft",
  guideUiChecked: "UI geprüft",
  guideScopeTip: "Kern-Implementierungsdateien getrennt von Test- und generierten Dateien",
  guideCoreFilesCount: "{{ count }} Kern",
  guideTestAndGeneratedCount: "{{ count }} Test & generiert",
  guideOpenCiLogsTip: "CI-Logs öffnen",
  guideViewCiLogs: "CI-Logs ansehen",
  guideAcceptanceCriteria: "Akzeptanzkriterien",
  guideEvidence: "Nachweis",
  guideFindingsHeading: "Befunde ({{ count }})",
  guideFilterFindingsAria: "Befunde filtern",
  guideFilterAll: "Alle",
  guideFilterBlocking: "Blockierend ({{ count }})",
  guideFilterAdvisory: "Hinweis ({{ count }})",
  guideFilterCore: "Kerndateien",
  guideSeverityBlocking: "Blockierend",
  guideSeverityAdvisory: "Hinweis",
  guideCheckLabel: "Prüfung:",

  // Review Composer
  reviewComposerAria: "Review-Feedback hinzufügen",
  reviewComposerCancelAria: "Feedback abbrechen",
  reviewComposerCommentLabel: "Review-Kommentar",
  reviewComposerGeneralPlaceholder: "Allgemeines Feedback hinzufügen…",
  reviewComposerCommentPlaceholder: "Kommentar hinzufügen…",
  reviewComposerSavingAria: "Feedback wird gespeichert",
  reviewComposerPostAria: "Kommentar senden",
  reviewComposerPostTitle: "Kommentar senden (Enter)",
  reviewComposerPost: "Senden",
  reviewFrameAltReconstructed: "DOM-Rekonstruktion des ausgewählten Elements",
  reviewFrameAltCaptured: "Erfasster QA-Frame",
  reviewFrameAltOriginal: "Ursprünglicher Review-Frame",

  // Review Feedback Item
  feedbackStatusReadyToRecheck: "Bereit zur Nachprüfung",
  feedbackStatusResolved: "Erledigt",
  feedbackStatusRevisionRunning: "Überarbeitung läuft",
  feedbackStatusRevisionSent: "Überarbeitung gesendet",
  feedbackStatusRevisionRetry: "Überarbeitung erneut versuchen",
  feedbackAriaCommentBy: "Kommentar von {{ author }}",
  feedbackAriaThreadBy: "Thread von {{ author }}",
  feedbackTimeTitlePrevious: "{{ time }} · Frühere Quellbasis {{ sha }}",
  feedbackTimeTitleCurrent: "{{ time }} · Quellbasis {{ sha }}",
  feedbackVideoTime: "Video · {{ time }}",
  feedbackViewSavedFrameAria: "Gespeicherten QA-Frame ansehen",
  feedbackContextReconstructed: "Rekonstruierter Element-Kontext",
  feedbackContextSaved: "Gespeicherter Feedback-Kontext",
  feedbackSavedQaFrame: "Gespeicherter QA-Frame",
  feedbackLivePreview: "Live Preview",
  feedbackLivePreviewElement: "Live Preview · {{ element }}",
  feedbackCloseContext: "Kontext schließen",
  feedbackEarlierCommit: "Früherer Commit · {{ sha }}",
  feedbackCurrentCommit: "Commit · {{ sha }}",
  feedbackNoContextImage: "Kein Kontextbild. Seite und Element-Anker sind gespeichert.",
  feedbackCapturedLivePreviewNote:
    "Aus der Live Preview erfasst (kann uncommittete Änderungen enthalten).",
  feedbackApproximateSnapshotNote:
    "Ungefährer Element-Schnappschuss — kann leicht von der Live-Seite abweichen.",
  feedbackEarlierReplyOne: "{{ count }} frühere Antwort",
  feedbackEarlierReplyOther: "{{ count }} frühere Antworten",
  feedbackReply: "Antworten",
  feedbackReopen: "Wieder öffnen",
  feedbackResolve: "✓ Erledigen",
  feedbackNeedsChanges: "Änderungen nötig",
  feedbackReplyToAria: "Antwort an {{ author }}",
  feedbackReplyToPlaceholder: "Antwort an {{ author }}…",

  // Review Panel, Body, Sections, Player, Preview, Recording
  reviewLoading: "Review wird geladen… Feedback ist verfügbar, sobald es geladen ist.",
  reviewUnavailableReload:
    "Review ist nicht verfügbar. Lade das Review neu, bevor du Feedback hinzufügst.",
  reviewReload: "Review neu laden",
  reviewStageModeAria: "QA-Ansichtsmodus",
  reviewStageRecording: "Aufnahme",
  reviewStageExitFullscreenAria: "Vollbild beenden",
  reviewStageFullscreenAria: "QA-Ansicht im Vollbild",
  reviewStageExitFullscreenTitle: "Vollbild beenden (Esc)",
  reviewStageFullscreen: "Vollbild",
  reviewStageExit: "Beenden",
  reviewInlineGeneralPlaceholder: "Allgemeines Feedback hinzufügen… (Enter zum Senden)",
  reviewRequestingRevisionOne: "Überarbeitung wird angefordert… · {{ count }} Thread",
  reviewRequestingRevisionOther: "Überarbeitung wird angefordert… · {{ count }} Threads",
  reviewRequestRevisionOne: "Überarbeitung anfordern · {{ count }} Thread",
  reviewRequestRevisionOther: "Überarbeitung anfordern · {{ count }} Threads",
  reviewReviseThreadsTitleOne:
    "{{ count }} berechtigten offenen Thread überarbeiten. Kommentare und Threads, die auf eine Nachprüfung warten, sind ausgenommen.",
  reviewReviseThreadsTitleOther:
    "{{ count }} berechtigte offene Threads überarbeiten. Kommentare und Threads, die auf eine Nachprüfung warten, sind ausgenommen.",
  reviewFeedbackHeading: "Feedback",
  reviewCommentOnPreviewHeading: "Preview kommentieren",
  reviewHeading: "Review",
  reviewNoOpenThreads: "Keine offenen Threads",
  reviewOpenThreadsBlockOne: "{{ count }} offener Thread blockiert Delivery",
  reviewOpenThreadsBlockOther: "{{ count }} offene Threads blockieren Delivery",
  reviewOpenLivePreview: "Live Preview öffnen",
  reviewAddFeedback: "Feedback hinzufügen",
  reviewReloadBeforeFeedback: "Lade das Review neu, bevor du Feedback hinzufügst.",
  reviewWaitBeforeFeedback: "Warte, bis das Review geladen ist, bevor du Feedback hinzufügst.",
  reviewRetryCorrection: "Korrekturanfrage erneut senden",
  reviewRetrySave: "Speichern wiederholen",
  reviewFeedbackUnavailable: "Dieses Feedback ist nicht mehr verfügbar.",
  reviewNoFeedbackYet:
    "Noch kein Feedback. Füge allgemeines Feedback hinzu oder kommentiere in der QA-Aufnahme oder Live Preview.",
  reviewResolvedCount: "Erledigt ({{ count }})",
  reviewLoadFailed:
    "Review konnte nicht geladen werden. Lade das Review neu, um es erneut zu versuchen.",
  reviewReadOnly: "Dieses Review ist schreibgeschützt.",
  reviewSectionAria: "Visuelles Review",
  playerTimelineAria: "QA-Zeitleiste",
  playerTimelineValue: "{{ current }} von {{ total }}",
  playerFeedbackMarkerAria: "QA-Feedback {{ index }} bei {{ time }}",
  playerFeedbackMarkerTitle: "{{ time }} · {{ body }}",
  playerControlsLegend: "QA-Wiedergabesteuerung",
  playerPlayAria: "QA-Aufnahme abspielen",
  playerPauseAria: "QA-Aufnahme pausieren",
  playerPlay: "Abspielen",
  playerPrevScenario: "Vorheriges Szenario",
  playerNextScenario: "Nächstes Szenario",
  playerExitFullScreen: "Vollbild beenden",
  playerFullScreen: "Vollbild",
  previewSelectionUnavailable:
    "Diese App hat die Elementauswahl nicht aktiviert. Du kannst hier trotzdem allgemeines Feedback hinterlassen.",
  previewFinishDraftFirst:
    "Schließe dein aktuelles Feedback erst ab oder brich es ab. Dein Entwurf bleibt erhalten.",
  previewFeedbackInTicket: "Feedback im Ticket",
  previewDoneCommenting: "Kommentieren beenden",
  previewContinueFeedback: "Feedback fortsetzen",
  previewHintSelecting:
    "Fahre über ein Element und klicke. Tab und Enter funktionieren ebenfalls. Esc beendet den Modus.",
  previewHintOpening: "Kommentarmodus wird geöffnet…",
  previewFeedbackAria: "Preview-Feedback",
  previewCloseFeedback: "Feedback schließen",
  recordingCheckFlowManually: "Prüfe diesen Ablauf manuell in der Live Preview.",
  recordingOpenFeedbackAria: "QA-Feedback {{ index }} öffnen",
  recordingComment: "Kommentieren",
  recordingChoosePointAria: "Punkt auf dem pausierten QA-Frame wählen",
  recordingClickToPin: "Klicke auf eine beliebige Stelle im Bild, um einen Kommentar anzuheften",
  recordingChaptersAria: "QA-Kapitel",
  recordingScenarioStatusPassed: "Bestanden",
  recordingScenarioStatusFailed: "Fehlgeschlagen",
  recordingScenarioStatusUnverified: "Manuell prüfen",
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
  recordingEmptyNone: "Noch keine vollständige QA-Aufnahme vorhanden.",
};
