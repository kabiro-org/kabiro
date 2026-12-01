import type { MatchingTranslations } from "../../types";
import type { workspaceEn } from "../en/workspace";

export const workspaceDe: MatchingTranslations<typeof workspaceEn> = {
  // Developer IDE Workspace
  ideTitle: "Kabiro IDE",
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
  ideRestartingEditor: "Editor wird neu gestartet…",
  idePreparingEditor: "Editor wird vorbereitet…",
  ideEditorStillOpening: "Der Editor öffnet noch. Du kannst kurz warten oder neu verbinden.",
  ideOpeningEditor: "Editor wird geöffnet…",
  ideReconnectingShort: "Verbindung wird wiederhergestellt…",

  // Workspace Sharing
  sharingBarLabel: "Workspace-Zusammenarbeit",
  sharingWorkspaceLabel: "Workspace",
  sharingChooseAria: "Geteilten Workspace wählen",
  sharingChoosePlaceholder: "Workspace wählen",
  sharingMyWorkspace: "Mein Workspace",
  sharingOwnersWorkspace: "Workspace von {{ name }}",
  sharingShareWorkspace: "Workspace teilen",
  sharingEnableSharedEditing: "Gemeinsames Bearbeiten aktivieren",
  sharingSubmitSavedCheckout: "Gespeicherten Stand einreichen",
  sharingActionAvailabilityAria: "Verfügbarkeit der Workspace-Aktionen",
  sharingPersonalWorkspaceEyebrow: "Persönlicher Workspace",
  sharingCloseDialogAria: "Workspace teilen schließen",
  sharingInviteBody:
    "Lade Entwickler aus diesem Projekt zum Zuschauen oder Mitarbeiten ein. Ihr teilt denselben Workspace, Dateien, Prozesse und Umgebung.",
  sharingRemoveWarning:
    "Das Entfernen des Zugriffs stoppt keine laufenden Befehle. Brich einzelne Befehle bei Bedarf separat ab oder pausiere den Workspace.",
  sharingNoDevelopers: "Keine weiteren Entwickler in diesem Projekt verfügbar.",
  sharingAccessForMember: "Zugriff für {{ name }}",
  sharingPermissionNone: "Kein Zugriff",
  sharingPermissionObserve: "Zuschauen",
  sharingPermissionCollaborate: "Mitarbeiten",
  sharingAccessUnavailable: "Workspace-Zugriff ist nicht verfügbar",
  sharingCouldNotOpen: "Freigabe konnte nicht geöffnet werden",
  sharingOutcomeUnconfirmed:
    "Das Ergebnis der Freigabe konnte nicht bestätigt werden. Öffne den Dialog erneut, um den aktuellen Stand zu sehen.",
  sharingSubmitConfirm:
    "Gespeicherten Stand mit {{ count }} geänderten Dateien zur Prüfung und zum Auto-Review einreichen? Ungespeicherte Änderungen im Editor bleiben lokal und es wird noch nichts veröffentlicht.",
  sharingSubmittedSuccess: "Gespeicherter Stand wurde zur Prüfung und zum Auto-Review eingereicht.",
  sharingSubmittedState:
    "Einreichung als {{ state }} gespeichert. Es wurde noch nichts veröffentlicht.",
  sharingSubmissionUnconfirmed:
    "Das Ergebnis der Einreichung konnte noch nicht bestätigt werden. Beobachte kurz den Status.",
  sharingShareTip: "Diesen Workspace teilen",
  sharingShareShort: "Teilen",
  sharingShareEditingShort: "Bearbeiten teilen",
  sharingSubmitCheckoutShort: "Stand einreichen",
  sharingCheckingAccess: "Workspace-Zugriff wird geprüft…",
  sharingEditingStatusUnavailable: "Bearbeitungsstatus nicht verfügbar",
  sharingSharedEditingEnabled: "Gemeinsames Bearbeiten aktiv",
  sharingPrivateEditing: "Privates Bearbeiten",
  sharingReasonChooseWorkspace: "Wähle einen Workspace aus, um den Dateizugriff zu prüfen.",
  sharingReasonAccessUnconfirmed:
    "Workspace-Zugriff konnte nicht bestätigt werden. Die Schreibrechte bleiben unverändert.",
  sharingReasonStopPending: "Agent-Stopp noch unbestätigt. Prüfe den Status in diesem Ticket.",
  sharingReasonNeedsHumanWriter:
    "{{ status }}. Für gemeinsames Bearbeiten oder Einreichen brauchst du aktive Schreibrechte.",
  sharingReasonHandoffUnconfirmed:
    "Die Übergabe ist noch unbestätigt. Die Schreibrechte bleiben unverändert.",
  sharingReasonTakeOverFirst:
    "Übernimm zuerst die Bearbeitung in diesem Ticket, bevor du gemeinsames Bearbeiten aktivierst oder Code einreichst.",
  sharingReasonFileAccessUnavailable:
    "Dateizugriff ist nicht verfügbar. Deine offenen Änderungen im Editor bleiben erhalten — versuche es gleich noch einmal.",
  sharingReasonPausedCompute:
    "Der Workspace ist pausiert. Öffne eine Datei, um ihn aufzuwecken, bevor du ihn teilst oder Code einreichst. Offene Editor-Änderungen bleiben erhalten.",
  sharingReasonComputeStarting:
    "Workspace startet gerade. Der Dateizugriff ist gleich bereit — offene Änderungen im Editor bleiben erhalten.",
  sharingReasonFileAccessNotReady:
    "Dateizugriff ist noch nicht bereit. Der Workspace startet möglicherweise noch — offene Änderungen im Editor bleiben erhalten.",
  sharingReasonWorkspaceMustRun:
    "Der Ticket-Workspace muss laufen, bevor Code eingereicht werden kann.",

  // Automatic Delivery Settings
  deliveryTitle: "Automatisch veröffentlichen",
  deliveryDescription:
    "Veröffentlicht berechtigte Tickets automatisch, sobald Prüfungen und Auto-Review bestanden sind. Infrastruktur, Migrationen, Upgrades und Richtlinien brauchen weiterhin deine Freigabe.",
  deliveryOnlyManagerDisable:
    "Nur eine Projektleitung kann das automatische Veröffentlichen abschalten.",
  deliveryNeedsDeveloper: "Zum Aktivieren brauchst du Entwickler-Zugriff auf dieses Projekt.",
  deliveryOnlyManagerDeveloper:
    "Nur eine Projektleitung mit Entwickler-Zugriff kann das automatische Veröffentlichen aktivieren.",
  deliveryLoadError: "Einstellungen konnten nicht geladen werden.",
  deliverySaveUnconfirmed:
    "Einstellung konnte nicht bestätigt werden. Versuche es einfach noch einmal.",
  deliverySavedPrefix: "Gespeichert.",
  deliveryStatusEnabled: "Automatisches Veröffentlichen ist für berechtigte Tickets aktiv.",
  deliveryStatusInactive:
    "Die Freigabe zum automatischen Veröffentlichen ist abgelaufen. Erneuere sie, um sie wieder zu aktivieren.",
  deliveryStatusManual: "Jedes Ticket wartet vor dem Veröffentlichen auf deine Freigabe.",
  deliveryRevokeDelegation: "Abgelaufene Freigabe widerrufen",
  deliveryDisable: "Automatisches Veröffentlichen abschalten",
  deliveryEnable: "Automatisches Veröffentlichen aktivieren",
  deliveryReload: "Einstellungen neu laden",
  deliveryLoading: "Einstellungen werden geladen…",
  deliveryConsentLabel:
    "Kabiro darf berechtigte, geprüfte Tickets — einschließlich neuer Features — im Rahmen meiner Projektberechtigung automatisch veröffentlichen.",
  deliveryConfirm: "Automatisches Veröffentlichen aktivieren",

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

  // Runtime Preview Workspace
  runtimeOpeningPreview: "Vorschau wird geöffnet…",
  runtimeNoPreview: "Für dieses Projekt ist noch keine Vorschau geöffnet.",
  runtimeReconnecting: "Verbindung unterbrochen. Verbindung zum Workspace wird wiederhergestellt…",
  runtimeCleanupFailed:
    "Die vorherige Vorschau wird noch beendet. Warte kurz, bevor du eine neue startest.",
  runtimeMainPreviewFailed: "Die Live-App-Vorschau konnte nicht gestartet werden.",
  runtimeWaitingForWorkspace:
    "Wartet auf einen freien Workspace. Die Vorschau startet automatisch, sobald Platz frei ist.",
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
  runtimeFactoryPreview: "Vorschau",
  runtimeViewLogs: "Logs ansehen",
  runtimePreviewConnectionAria: "Vorschau-Verbindung",
  runtimePreviewUnreachable: "Vorschau ist nicht erreichbar. Verbindung wird wiederhergestellt…",
  runtimeTryingFor: "Versuche seit {{ elapsed }}…",
  runtimeWaitingFor: "Wartet seit {{ elapsed }}…",
  runtimeReloadView: "Ansicht neu laden",
  runtimeViewLogsInIde: "Logs in der IDE ansehen",
  previewAppOnPort: "die App auf Port {{ port }}",
  previewAppGeneric: "die App",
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

  // Writer Status (Shared Editing)
  writerTransferFailed: "Bearbeitung konnte nicht übergeben werden. Prüfe den Status.",
  writerStatusUnavailable:
    "Bearbeitungsstatus nicht verfügbar. Die Schreibrechte bleiben unverändert.",
  writerCheckingStatus: "Bearbeitungsstatus wird geprüft…",
  writerSharedEditingAria: "Gemeinsames Bearbeiten",
  writerReleaseEditing: "Bearbeitung freigeben",
  writerGiveEditingTo: "Bearbeitung an {{ name }} übergeben",
  writerEditingRequested: "Bearbeitung angefordert",
  writerRequestEditing: "Bearbeitung anfordern",
  writerTakeOverEditing: "Bearbeitung übernehmen",
  writerContinueRelease: "Freigabe fortsetzen",
  writerConfirmIdleTakeover:
    "Zuletzt gab es keine Änderungen. Beim Übernehmen werden laufende Befehle gestoppt — ungespeicherte Editor-Änderungen bleiben lokal erhalten.",
  writerConfirmRelease:
    "Speichere zuerst deine Dateien. Danach werden deine laufenden Befehle gestoppt und deine Schreibrechte beendet.",
  writerTransferring: "Wird übergeben…",
  writerChanged:
    "Die Schreibrechte haben gewechselt. Prüfe kurz den aktuellen Stand und versuche es erneut.",
  writerStopPending: "Agent-Stopp noch unbestätigt. Prüfe den Status in diesem Ticket.",
  writerYouAreEditing: "Du bearbeitest gerade",
  writerAnotherDeveloper: "Ein anderes Teammitglied",
  writerHoldsEditingIdle: "{{ name }} bearbeitet · aktuell inaktiv",
  writerIsEditing: "{{ name }} bearbeitet gerade",
  writerReleasing: "Bearbeitung wird freigegeben · laufende Befehle werden gestoppt",
  writerTransferringTo: "Bearbeitung wird an {{ name }} übergeben",
  writerHandoffInProgress: "Übergabe läuft",
  writerAgentOutcomeUnconfirmed: "Agent-Ergebnis unbestätigt",
  writerAgentWorkFailed: "Agent-Durchlauf fehlgeschlagen",
  writerAgentWorkSettled: "Agent fertig",
  writerAgentPreparing: "Agent bereitet vor",
  writerAgentWorking: "Agent arbeitet",
  writerAgentDelegatedBy: "{{ label }} · delegiert von {{ name }}",
  writerAgentRequestedBy: "{{ label }} · gestartet von {{ name }}",
  writerEditingAvailable: "Bereit zum Bearbeiten",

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
  guideBadgeInProgress: "In Arbeit",
  guideAria: "Prüfungen und Kriterien",
  guideCriteriaVerified: "{{ passed }}/{{ total }} Kriterien geprüft",
  guideUiChecked: "UI geprüft",
  guideScopeTip: "Kern-Dateien getrennt von Tests und generierten Dateien",
  guideCoreFilesCount: "{{ count }} Kern",
  guideTestAndGeneratedCount: "{{ count }} Test & generiert",
  guideOpenCiLogsTip: "CI-Logs öffnen",
  guideViewCiLogs: "CI-Logs ansehen",
  guideAcceptanceCriteria: "Akzeptanzkriterien",
  guideEvidence: "Details",
  guideFindingsHeading: "Hinweise ({{ count }})",
  guideFilterFindingsAria: "Hinweise filtern",
  guideFilterAll: "Alle",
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
  feedbackStatusResolved: "Erledigt",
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
  reviewInlineGeneralPlaceholder: "Allgemeines Feedback schreiben… (Enter zum Senden)",
  reviewRequestingRevisionOne: "Änderungen werden angefordert ({{ count }})…",
  reviewRequestingRevisionOther: "Änderungen werden angefordert ({{ count }})…",
  reviewRequestRevisionOne: "Änderungen anfordern ({{ count }})",
  reviewRequestRevisionOther: "Änderungen anfordern ({{ count }})",
  reviewReviseThreadsTitleOne:
    "{{ count }} offenen Thread zur Überarbeitung senden. Allgemeine Notizen und Threads in Nachprüfung werden nicht mitgesendet.",
  reviewReviseThreadsTitleOther:
    "{{ count }} offene Threads zur Überarbeitung senden. Allgemeine Notizen und Threads in Nachprüfung werden nicht mitgesendet.",
  reviewFeedbackHeading: "Feedback",
  reviewCommentOnPreviewHeading: "Vorschau kommentieren",
  reviewHeading: "Review",
  reviewNoOpenThreads: "Keine offenen Threads",
  reviewOpenThreadsBlockOne: "{{ count }} offener Thread blockiert die Veröffentlichung",
  reviewOpenThreadsBlockOther: "{{ count }} offene Threads blockieren die Veröffentlichung",
  reviewOpenLivePreview: "Live-Vorschau öffnen",
  reviewAddFeedback: "Feedback geben",
  reviewReloadBeforeFeedback: "Lade das Review neu, bevor du Feedback gibst.",
  reviewWaitBeforeFeedback: "Warte kurz, bis das Review geladen ist.",
  reviewRetryCorrection: "Änderungsanfrage erneut senden",
  reviewRetrySave: "Erneut speichern",
  reviewFeedbackUnavailable: "Dieses Feedback ist nicht mehr verfügbar.",
  reviewNoFeedbackYet:
    "Noch kein Feedback. Schreibe eine allgemeine Notiz oder kommentiere direkt in der Aufnahme oder Live-Vorschau.",
  reviewResolvedCount: "Erledigt ({{ count }})",
  reviewLoadFailed:
    "Review konnte nicht geladen werden. Lade es neu, um es noch einmal zu versuchen.",
  reviewReadOnly: "Dieses Review ist schreibgeschützt.",
  reviewSectionAria: "Visuelles Review",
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

  // Additional workspace sharing & IDE source checks
  sharingReasonEditingStatusUnavailable:
    "Bearbeitungsstatus nicht verfügbar. Die Schreibrechte bleiben unverändert.",
  sharingListingUnavailable: "Workspace-Liste ist nicht verfügbar.",
  sharingAccessChanged:
    "Workspace-Zugriff hat sich geändert. Prüfe den ausgewählten Workspace erneut.",
  ideSourceCheckRunning: "Dateizugriff-Prüfung {{ check }}: Workspace-Dateien werden geprüft…",
  ideSourceStopped:
    "Workspace-Dateien sind gestoppt. Öffne diesen Workspace erneut, um sie vorzubereiten.",
  ideSourceCheckUnavailable:
    "Dateizugriff-Prüfung {{ check }}: weiterhin nicht verfügbar. Keine Arbeit wurde neu gestartet.",
  ideSourceStoppedOrFailed:
    "Dateizugriff des Workspaces ist gestoppt oder fehlgeschlagen. Behalte deine offenen Editor-Änderungen.",
  ideSourceWaitPaused: "Workspace wird ausgewählt; Dateizugriff kann den Workspace aufwecken",
  ideSourceWaitReady: "Workspace-Dateien werden im Editor geöffnet",
  ideSourceWaitPreparing: "Dateizugriff wird vorbereitet",
  ideSourceWaitChecking: "Dateizugriff wird geprüft",
};
