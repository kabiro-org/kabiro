import type { MatchingTranslations } from "../../types";
import type { settingsOpsEn } from "../en/settingsOps";

export const settingsOpsDe: MatchingTranslations<typeof settingsOpsEn> = {
  // Shared ops labels
  scopeOnlyMe: "Nur ich",
  scopeThisProject: "Dieses Projekt",
  backToLibrary: "Zurück zur Bibliothek",
  resumeDraft: "Entwurf fortsetzen",
  discardDraft: "Entwurf verwerfen",
  filter: "Filter",
  filterWithCount: "Filter · {{ count }}",
  filterOwnership: "Zugehörigkeit",
  filterAllOwners: "Alle Eigentümer",
  filterWorkType: "Arbeitstyp",
  filterAllWorkTypes: "Alle Arbeitstypen",
  authorityKabiroLabel: "Kabiro-Standards verwalten",
  authorityKabiroDetail: "Änderungen gelten für alle in Kabiro, sofern nicht überschrieben.",
  authorityProjectLabel: "Projektstandards verwalten",
  authorityProjectDetail: "Gemeinsame Standards für {{ project }}.",
  authorityPersonalLabel: "Persönliche Auswahl",
  authorityPersonalDetail: "Betrifft nur deine eigenen Sitzungen.",
  availabilityForYou: "Für dich",
  availabilityForYouInProject: "Für dich in {{ project }}",
  availabilityProjectDefaults: "Standards für {{ project }}",
  availabilityKabiroDefaults: "Standards für alle in Kabiro",
  optionEnable: "Aktivieren",
  optionDisable: "Deaktivieren",
  optionRequired: "Erforderlich",
  viewHistory: "Verlauf ansehen",
  fieldWhenToUse: "Wann verwenden",
  details: "Details",

  // Skills
  skillsCountOne: "{{ count }} Skill",
  skillsCountOther: "{{ count }} Skills",
  skillsLibraryActionsAria: "Aktionen der Skill-Bibliothek",
  skillsImportDraftBlockedTitle: "Schließe deinen Entwurf ab oder verwirf ihn vor dem Import",
  skillsAddBtn: "Skill hinzufügen",
  skillsSearchAria: "Skills durchsuchen",
  skillsSearchPlaceholder: "Skill finden",
  skillsFilterAvailability: "Verfügbarkeit",
  skillsFilterAnyAvailability: "Jede Verfügbarkeit",
  skillsReloadLibrary: "Bibliothek neu laden",
  skillsLoadError: "Bibliothek konnte nicht geladen werden. Lade sie erneut.",
  skillsRefreshError:
    "Die Aktion wurde abgeschlossen, aber die Bibliothek konnte nicht aktualisiert werden. Lade sie neu, um das Ergebnis zu sehen.",
  skillsSavedNotice: "Skill gespeichert. Wähle aus, wo er aktiviert werden soll.",
  skillsLoading: "Skills werden geladen…",

  // Skills chat picker
  skillsPickerLoadError: "Skills konnten nicht geladen werden.",
  skillsPickerAria: "Verfügbare Skills",
  skillsPickerRetryHint: "{{ error }} Tippe erneut /, um es noch einmal zu versuchen.",
  skillsPickerLoading: "Verfügbare Skills werden geladen…",
  skillsPickerNoMatches: "Keine passenden Skills.",
  skillsPickerConflicts:
    "Benenne doppelte Skills in den Einstellungen um, um sie hier zu verwenden.",
  skillsPickerEmpty: "Keine Skills verfügbar.",

  // Skills choice & availability controls
  skillsChoiceAria: "Auswahl für {{ name }} ({{ role }})",
  skillsFollowDefaultsOn: "Standards folgen · Ein",
  skillsFollowDefaultsOff: "Standards folgen · Aus",
  skillsAvailabilityIncompatible: "Nicht kompatibel",
  skillsAvailabilityRequiredBy: "Erforderlich durch {{ scope }}",
  skillsAvailabilityOnPersonal: "Ein · Deine Auswahl",
  skillsAvailabilityOnDefault: "Ein · {{ scope }}-Standard",
  skillsAvailabilityOffPersonal: "Aus · Deine Auswahl",
  skillsAvailabilityOff: "Aus",

  // Skills gallery & detail
  skillsScopePersonalLabel: "Meine Skills",
  skillsScopePersonalHint: "Deine persönliche Skill-Auswahl",
  skillsScopeSystemHint: "Installationsweite Standards für alle",
  skillsScopeAria: "Skill-Bereich",
  skillsGalleryAria: "Skill-Galerie",
  skillsEmptyTitle: "Keine passenden Skills",
  skillsEmptyBody:
    "Versuche eine andere Suche oder setze die Filter zurück. Du kannst auch einen Skill erstellen oder importieren.",
  skillsDetailAria: "Skill-Details",
  skillsActionsAria: "Skill-Aktionen",
  skillsEditDraftBlockedTitle: "Setze deinen bestehenden Entwurf zuerst fort oder verwirf ihn.",
  skillsEditSkill: "Skill bearbeiten",
  skillsNewSkill: "Neuer Skill",
  skillsEditDraftBlockedThis:
    "Setze deinen bestehenden Entwurf fort oder verwirf ihn, bevor du diesen Skill bearbeitest.",
  skillsEditDraftBlockedAnother:
    "Setze deinen bestehenden Entwurf fort oder verwirf ihn, bevor du einen anderen Skill bearbeitest.",
  skillsPersonalLibrary: "Persönliche Bibliothek",
  skillsScopeLibrary: "{{ scope }}-Bibliothek",
  skillsRequiredRoleStatus: "{{ role }} · {{ status }}",
  skillsAvailabilityAria: "Skill-Verfügbarkeit",
  skillsSelectProjectHint:
    "Wähle ein Projekt aus, um Skills zu aktivieren. Deine persönliche Bibliothek gilt projektübergreifend.",
  skillsHelpManualOnly:
    "Nur manuell. Rufe /{{ key }} explizit auf, um ihn zu laden. Änderungen gelten nur für neue Arbeit.",
  skillsHelpAutomatic:
    "Aktivierte Skills stehen bei Bedarf zur Verfügung, werden aber nicht garantiert geladen. Änderungen gelten nur für neue Arbeit.",

  // Skills import
  skillsImportPreviewError: "Vorschau für dieses Paket konnte nicht geladen werden",
  skillsImportMissingSkillMd: "Wähle eine SKILL.md oder einen Ordner, der sie enthält",
  skillsImportTooLarge: "Das Paket ist zu groß. Wähle maximal 65 Dateien mit insgesamt 1,4 MB.",
  skillsImportIncompleteDir: "Wähle einen vollständigen Skill-Ordner aus",
  skillsImportTitle: "Skill importieren",
  skillsImportDesc:
    "Bring deine eigenen Anweisungen und Ressourcen mit. Prüfe die Vorschau, bevor du eine private Kopie speicherst. Durch den Import wird der Skill weder aktiviert noch geteilt.",
  skillsImportSource: "Importquelle",
  skillsImportSourceFile: "SKILL.md-Datei",
  skillsImportSourceDirectory: "Skill-Ordner",
  skillsImportSourceRepository: "Öffentliches GitHub-Repository",
  skillsImportDirHelp:
    "Wähle einen vollständigen Ordner aus, der SKILL.md und alle referenzierten Ressourcen enthält.",
  skillsImportRepoHelp:
    "Öffentliche GitHub-Importe erfordern einen exakten Commit, keinen beweglichen Branch oder Tag.",
  skillsImportRepoUrl: "Repository-URL",
  skillsImportExactCommit: "Exakter Commit",
  skillsImportCommitPlaceholder: "40-stelliger Commit-SHA",
  skillsImportSkillPath: "Skill-Pfad",
  skillsImportPreparing: "Vorschau wird vorbereitet…",

  // Skills revision details & editor
  skillsInstructionsAria: "Skill-Anweisungen",
  skillsSourceFilesVersionTitle: "Quelle, Dateien & Version",
  skillsSourceFilesVersionSubtitle: "Version {{ version }} · /{{ key }}",
  skillsInspectSourceBtn: "Quelle & Dateien prüfen",
  skillsBinaryAssetChars: "Binärdatei, {{ count }} Base64-Zeichen",
  skillsOriginHeading: "Herkunft",
  skillsOriginMeta: "Commit {{ commit }} · {{ path }} · {{ licence }}",
  skillsCheckSourceUpdatesBtn: "Auf Quell-Updates prüfen",
  skillsLicenceHeading: "Lizenz",
  skillsOriginalSkillMd: "Original-SKILL.md",
  skillsErrAttachmentSize: "Jeder Anhang muss kleiner als 700 KB sein",
  skillsErrAttachmentDuplicate: "Ein Anhang namens {{ name }} existiert bereits",
  skillsErrAttachFailed: "Dateien konnten nicht angehängt werden",
  skillsErrCheckSkill: "Bitte prüfe den Skill",
  skillsSaveNoticeLaterChanges:
    "Übermittelte Version gespeichert. Speichere erneut, um deine späteren Änderungen und Anhänge einzubeziehen.",
  skillsErrSaveFailed: "Skill konnte nicht gespeichert werden",
  skillsEditorAria: "Skill-Editor",
  skillsScopeEveryone: "Alle in Kabiro",
  skillsSaveVersionNote:
    "Beim Speichern entsteht eine exakte Version. Aktiviere sie danach für neue Arbeit. Eine persönliche Version, die in gemeinsamer Projektarbeit genutzt wird, kann von Mitarbeitenden eingesehen werden.",
  skillsEditorOptionsAria: "Dateien, Quelle und Optionen",
  skillsEditorOptionsTitle: "Dateien, Quelle & Optionen",
  skillsInvocationName: "Aufrufname",
  skillsCompareWithSaved: "Mit gespeicherter Version vergleichen",
  skillsAvailableIn: "Verfügbar in",
  skillsManualOnlyCheckbox: "Nur laden, wenn ich /{{ key }} aufrufe",
  skillsAddReference: "Referenz hinzufügen",
  skillsAttachFiles: "Dateien anhängen",
  skillsPackageFilesCount: "{{ count }} Paketdateien",
  skillsFileKindBinary: "Binärdatei",
  skillsFileKindExecutable: "Ausführbare Ressource",
  skillsFileKindText: "Textressource",
  skillsRemoveFile: "{{ path }} entfernen",
  skillsImportedFrom: "Importiert aus {{ repository }}, Commit {{ commit }}. {{ licence }}.",
  skillsConfirmWarnings: "Ich habe diese Kompatibilitäts- und Quelldetails geprüft",
  skillsReadingAttachments: "Anhänge werden gelesen…",
  skillsSaveBtn: "Skill speichern",

  // MCP authorization
  mcpAuthConfirmError:
    "Kabiro konnte diese Autorisierung nicht bestätigen. Über diese Seite wurde nichts freigegeben.",
  mcpAuthMissingRedirect: "Die Autorisierung enthält keine bestätigte Weiterleitung.",
  mcpAuthGenericError: "Die MCP-Autorisierung konnte nicht abgeschlossen werden.",
  mcpAuthHeroTitle: "Dein Agent. Kabiro-Compute.",
  mcpAuthHeroDesc:
    "Verbinde einen lokalen Coding-Client mit deinen autorisierten Entwicklungs-Workspaces.",
  mcpAuthFormTitle: "Mit Kabiro verbinden",
  mcpAuthSignedInAs: "Angemeldet als {{ user }}.",
  mcpAuthLoading: "Angeforderter Zugriff wird geladen…",
  mcpAuthRequesting: "{{ name }} fordert Zugriff über Kabiro MCP an.",
  mcpAuthReadAccessDesc:
    "Der Client kann die Projekte und Workspaces lesen, auf die dein Konto Zugriff hat. Projektberechtigungen gelten weiterhin.",
  mcpAuthAllowDevTools:
    "Entwicklungstools erlauben, einschließlich Dateien, Befehlen und gemeinsamer Compute-Steuerung.",
  mcpAuthNoSessionTransfer:
    "Deine lokalen Browser-Sitzungen und Zugangsdaten werden nicht übertragen.",
  mcpAuthConnectBtn: "Client verbinden",

  // MCP library & detail
  mcpStateDisconnected: "Nicht verbunden",
  mcpStateAuthorizing: "Autorisierung abschließen",
  mcpStateReady: "Verbunden",
  mcpStateReconnect: "Erneute Verbindung erforderlich",
  mcpStateRevoked: "Getrennt",
  mcpHeaderChooseSource: "Quelle auswählen",
  mcpSourcesCountOne: "{{ count }} Quelle",
  mcpSourcesCountOther: "{{ count }} Quellen",
  mcpLibraryActionsAria: "Aktionen der MCP-Bibliothek",
  mcpOtherServiceBtn: "Anderer Dienst",
  mcpAddBtn: "MCP hinzufügen",
  mcpHeaderSubtitle: "Verbinde externe Tools und Kontext mit deiner Projektarbeit.",
  mcpSearchAria: "MCP-Verbindungen durchsuchen",
  mcpSearchPlaceholder: "Verbindung finden",
  mcpScopePersonalLabel: "Meine Verbindungen",
  mcpScopePersonalHint: "Deine persönlichen MCP-Verbindungen",
  mcpScopeSystemHint: "Installationsweite MCP-Standards",
  mcpScopeAria: "MCP-Bereich",
  mcpGalleryAria: "MCP-Galerie",
  mcpEmptyTitle: "Keine passenden Verbindungen",
  mcpEmptyBody: "Versuche eine andere Suche oder setze die Filter zurück.",
  mcpRecommendationsAria: "Empfohlene MCP-Verbindungen",
  mcpConnectServiceHeading: "Dienst verbinden",
  mcpRecommendedHeading: "Empfohlene Vorlagen",
  mcpRecommendedDescSentry:
    "Fehlerdetails und Stacktraces auslesen. Nutze einen Endpunkt, der auf dein Sentry-Projekt begrenzt ist.",
  mcpRecommendedDescDatadog:
    "Fehler, Logs und Traces analysieren. Wähle deine Datadog-Region und ein schreibgeschütztes Konto.",
  mcpMonitoringRecommendationsDesc:
    "Wähle unten einen Dienst aus oder nutze Anderer Dienst für einen eigenen Remote-MCP-Endpunkt.",
  mcpMonitoringSetupAria: "Input-Verbindung einrichten",
  mcpMonitoringSetupTitle: "Quelle für {{ project }} verbinden",
  mcpMonitoringSetupDesc:
    "Verbinde eine Lese-Quelle für diesen Input. Aufgabe und Webhook bleiben unter Inputs. Das Verbinden allein startet keine Arbeit.",
  mcpMonitoringSetupWrongProject:
    "Diese Einrichtung gehört zu {{ project }}. Kehre zu diesem Projekt zurück, um fortzufahren, oder gehe zurück zu den Inputs des aktuellen Projekts. Dein Entwurf wurde nicht verschoben.",
  mcpMonitoringSetupNoAccess:
    "Projektverwaltungsrechte sind erforderlich, um eine gemeinsame Quelle zu verbinden.",
  mcpDetailAria: "MCP-Details",
  mcpActionsAria: "MCP-Aktionen",
  mcpEditDefinition: "Definition bearbeiten",
  mcpDetailOrigin: "{{ scope }}-Bibliothek · Definition v{{ version }}",
  mcpConnectionAria: "MCP-Verbindung",
  mcpDefinitionNewerNotice:
    "Die gespeicherte Definition ist neuer als die verbundene Version. Verbinde sie erneut, um sie für neue Arbeit zu übernehmen. Bestehende Auswahlen wurden nicht geändert.",
  mcpReconnectHelpSystem:
    "Erneutes Verbinden ersetzt die Konto-Autorisierung und erfordert neue Projektfreigaben. Arbeit, die mit der alten Verbindung gestartet wurde, kann keine weiteren Abfragen ausführen. Trennen blockiert neue Abfragen hier; widerrufe oder rotiere die Zugangsdaten beim Anbieter bei Bedarf separat.",
  mcpReconnectHelp:
    "Erneutes Verbinden ersetzt die Konto-Autorisierung. Arbeit, die mit der alten Verbindung gestartet wurde, kann keine weiteren Abfragen ausführen. Trennen blockiert neue Abfragen hier; widerrufe oder rotiere die Zugangsdaten beim Anbieter bei Bedarf separat.",
  mcpAskManagerHelp:
    "Bitte die für die Verbindung zuständige Person, den Zugriff zu autorisieren und freizugeben. Zugangsdaten werden hier nie angezeigt.",
  mcpReadOnlyTokenLabel: "Lese-Zugriffstoken",
  mcpReconnectBtn: "Erneut verbinden",
  mcpConnectBtn: "Verbinden",
  mcpDisconnectBtn: "Trennen",
  mcpContinueSignIn: "Anmeldung fortsetzen",
  mcpRefreshStatus: "Status aktualisieren",
  mcpFinishSignInHint:
    "Schließe die Anmeldung im Tab des Anbieters ab und kehre dann hierher zurück, um die Verbindung zu aktualisieren.",
  mcpToolsTitle: "Aktivierte Tools",
  mcpToolReviewDesc:
    "Alle erkannten Tools sind standardmäßig aktiviert. Deaktiviere einzelne Tools, um sie vor Agents zu verbergen.",
  mcpToolDeclaresReadOnly: "Server deklariert Lesezugriff",
  mcpToolNoReadOnlyDeclaration: "Keine Lesezugriffs-Deklaration",
  mcpInputSchema: "Eingabeschema",
  mcpToolInputSchemaTitle: "Eingabeschema für {{ tool }}",
  mcpSaveToolsBtn: "Tool-Auswahl speichern",
  mcpProjectAccessAria: "Projektzugriff auf Verbindung",
  mcpAccessForProject: "Zugriff für {{ project }}",
  mcpGrantAccessDesc:
    "Durch die Freigabe darf dieses Projekt die über diese Verbindung verfügbaren Daten lesen. Zugangsdaten werden nicht kopiert.",
  mcpRevokeProjectAccess: "Projektzugriff widerrufen",
  mcpGrantProjectAccess: "Projektzugriff freigeben",
  mcpMonitoringNextAria: "Input-Einrichtung fortsetzen",
  mcpMonitoringNextTitle: "Einrichtung deines Inputs fortsetzen",
  mcpReadOnlyApproved: "Verbunden und bereit.",
  mcpMonitoringNextDesc:
    "Diese Verbindung liefert Kontext für eingehende Anfragen und deren Umsetzung. Aufgaben- und Freigabeeinstellungen des Inputs bleiben getrennt.",
  mcpMonitoringRequiresBothRoles:
    "Diese Quelle muss sowohl für Planung als auch für Build verfügbar sein.",
  mcpMonitoringGrantFirst: "Gib diesem Projekt oben zuerst Zugriff, bevor du fortfährst.",
  mcpUseForInputBtn: "Für Input verwenden",
  mcpAvailabilityAria: "MCP-Verfügbarkeit",
  mcpSelectProjectHint:
    "Wähle ein Projekt aus, um Verbindungen zu aktivieren. Deine persönliche Bibliothek gilt projektübergreifend.",
  mcpChoiceOffUntilEnabled: "Aus, bis aktiviert",
  mcpChoiceRequiredByPolicy: "Erforderlich durch {{ scope }}-Richtlinie",
  mcpChoiceOffByScope: "Aus durch {{ scope }}-Auswahl",
  mcpChoiceEnabledByScope: "Aktiviert durch {{ scope }}-Auswahl",
  mcpActivationNeedReady: "Verbinde diesen Server, bevor du ihn aktivierst.",
  mcpActivationNeedReviewVersion:
    "Verbinde diese Definitionsversion erneut, bevor du sie aktivierst.",
  mcpActivationNeedProjectGrant: "Gib diesem Projekt zuerst Zugriff, bevor du aktivierst.",
  mcpRoleChoiceLabel: "Auswahl für {{ role }}",
  mcpOptionInherit: "Übernehmen",
  mcpUseConnectedVersion: "Verbundene v{{ version }} für neue Arbeit verwenden",
  mcpAvailabilityHelp:
    "Änderungen gelten für neue Arbeit. Ein Widerruf des Zugriffs wirkt sofort. Persönliche Ergebnisse, die hier verwendet werden, werden in gemeinsamer Projektarbeit sichtbar.",
  mcpDefinitionHistoryTitle: "Definitionsverlauf",
  mcpVersionCount: "{{ count }} Versionen",

  // MCP editor
  mcpEditorSetupHeading: "{{ name }} einrichten",
  mcpEditorDefaultSource: "eine Quelle",
  mcpEditorEditTitle: "MCP-Definition bearbeiten",
  mcpEditorAddTitle: "MCP-Definition hinzufügen",
  mcpEditorSetupDesc:
    "Speichere diese Projektverbindung und melde dich dann an, um sie zu verbinden.",
  mcpEditorDefaultDesc:
    "Starte mit einem Remote-HTTPS-Endpunkt. Durch das Speichern wird die Definition weder verbunden noch aktiviert.",
  mcpEditorOtherDraftAlert:
    "Du hast bereits einen Entwurf außerhalb dieser Projekteinrichtung. Er wurde nicht verändert. Verwirf ihn, um diese Verbindung zu starten, oder kehre zur MCP-Bibliothek zurück, um ihn fertigzustellen.",
  mcpEditorDraftWrongProject:
    "Dieser Entwurf gehört weiterhin zu {{ project }}. Ein Projektwechsel ändert das Ziel nicht.",
  mcpEditorOriginalProject: "seinem ursprünglichen Projekt",
  mcpEditorHideSettings: "Verbindungseinstellungen ausblenden",
  mcpEditorShowSettings: "Verbindungseinstellungen",
  mcpEditorEndpointLabel: "MCP-Endpunkt",
  mcpEditorEndpointHelp: "Nur öffentliches HTTPS. Gib niemals Zugangsdaten in der Endpunkt-URL an.",
  mcpEditorAuthLabel: "Authentifizierung",
  mcpEditorAuthOAuth: "Mit OAuth verbinden",
  mcpEditorAuthNone: "Keine Authentifizierung",
  mcpEditorAvailableFor: "Verfügbar für",
  mcpEditorSaveIn: "Speichern in",
  mcpEditorKabiroLibrary: "Kabiro-Bibliothek",
  mcpEditorMonitoringSharedHelp:
    "Mit {{ project }} zum Ausarbeiten und Bauen geteilt. Andere Arbeit bleibt unverändert.",
  mcpEditorSaveDefinition: "Definition speichern",

  // Monitoring / Inputs
  monitoringIncidentDiagnosing: "Anforderungen werden vorbereitet",
  monitoringIncidentPrepared: "Ticket vorbereitet",
  monitoringIncidentInsufficientContext: "Mehr Kontext erforderlich",
  monitoringIncidentNotAppDefect: "Kein Anwendungsfehler",
  monitoringIncidentBlocked: "Erfordert Aufmerksamkeit",
  monitoringIncidentUncertain: "Ergebnis unbekannt",
  monitoringNoticeReenabled:
    "Input für neue Anfragen aktiviert. Frühere Arbeit wird nicht fortgesetzt.",
  monitoringNoticeEnabled: "Input für neue Anfragen aktiviert.",
  monitoringUnavailableSource: "Nicht verfügbare Quelle",
  monitoringBackToInputs: "Zurück zur Übersicht",
  monitoringSectionAria: "Projekt-Inputs",
  monitoringRetryLoading: "Inputs erneut laden",
  monitoringSaving: "Input wird gespeichert…",
  monitoringLoading: "Inputs werden geladen…",
  monitoringActionsAria: "Endpunkt-Aktionen",
  monitoringAddInputBtn: "Endpunkt hinzufügen",
  monitoringSubtitle:
    "Empfange Webhooks und OpenTelemetry-Traces (/v1/traces) für Fehler-Tickets und Agent-Auswertungen.",
  monitoringEndpointsCardTitle: "Webhooks & OpenTelemetry",
  monitoringEndpointsCardDesc:
    "Jeder Endpunkt akzeptiert sowohl JSON-Webhooks als auch Standard-OTLP/HTTP-Traces unter /v1/traces.",
  monitoringOtelPayloadsActive: "OTel-Traces aktiv",
  monitoringProdTracesRecorded:
    "{{ count }} Produktions-Traces für Agents erfasst (einsehbar unter Agents → Tests & Traces).",
  monitoringOtelSnippetLabel: "OpenTelemetry-Umgebungsvariable",
  monitoringCopySnippet: "Variable kopieren",
  monitoringCopySnippetSuccess: "Umgebungsvariable kopiert.",
  monitoringBadgeManager: "Projektmanager",
  monitoringBadgeManagerDetail: "Webhooks konfigurieren und eingehende Anfragen prüfen.",
  monitoringBadgeReadOnlyDetail: "Projektmanager-Zugriff erforderlich, um Inputs zu konfigurieren.",
  monitoringEditInput: "Input bearbeiten",
  monitoringNewInput: "Neuer Input",
  monitoringEditorSubtitle:
    "Gib diesem Webhook eine Aufgabe. Kabiro arbeitet eingehende Anfragen aus und erstellt automatisch Konzepte.",
  monitoringConfigAria: "Input-Konfiguration",
  monitoringDraftWrongProject:
    "Dieser Entwurf gehört zu {{ project }}. Kehre zu diesem Projekt zurück, um ihn zu speichern.",
  monitoringNamePlaceholder: "Produktfeedback",
  monitoringConnectedSources: "Verbundene Quellen",
  monitoringAddSourceBtn: "Quelle hinzufügen",
  monitoringAvailableSourcesAria: "Verfügbare gemeinsame Quellen",
  monitoringSourceScopeConnection: "{{ scope }}-Verbindung",
  monitoringNoSources: "Noch keine gemeinsamen Quellen verbunden.",
  monitoringSourcesSelectedHelp:
    "Ausgewählte Quellen müssen geprüft werden, bevor ein Ticket vorbereitet wird. Sie bleiben während des Builds verfügbar.",
  monitoringSourcesInheritedHelp: "Folgt gemeinsamen Projektquellen: {{ sources }}.",
  monitoringSourcesDefaultsHelp:
    "Folgt gemeinsamen Projektstandards. Es sind keine externen Quellen aktiviert; Payload und Projektwissen liefern den Kontext.",
  monitoringSourceUnavailableError:
    "Eine ausgewählte Quelle ist nicht verfügbar. Verbinde sie erneut oder entferne ihren Eintrag vor dem Speichern.",
  monitoringSaveAndEnableBtn: "Speichern & aktivieren",
  monitoringCreateInputBtn: "Input erstellen",
  monitoringLastReceived: "Zuletzt empfangen {{ time }}",
  monitoringWaitingFirstRequest: "Wartet auf die erste Anfrage",
  monitoringViewerHint:
    "Projektmanager konfigurieren Inputs. Du kannst empfangene Anfragen und vorbereitete Tickets einsehen.",
  monitoringConfiguredListAria: "Konfigurierte Inputs",
  monitoringEmptyTitle: "Gib externen Anfragen einen festen Eingang",
  monitoringEmptyBody:
    "Erstelle einen benannten Webhook für Feedback, Monitoring-Alarme oder deinen eigenen Agenten. Kabiro arbeitet Anfragen aus; das Bauen erfordert weiterhin eine Freigabe, sofern es nicht explizit delegiert wurde.",
  monitoringRowAria: "Input {{ name }}",
  monitoringProjectContext: "Projektkontext",
  monitoringDelegationHuman: "Menschliche Freigabe zur Umsetzung",
  monitoringDisableInput: "Input deaktivieren",
  monitoringRotateKeyMenu: "Schlüssel rotieren…",
  monitoringRotateTitle: "Schlüssel für {{ name }} rotieren?",
  monitoringRotateDesc:
    "Die alte URL funktioniert danach nicht mehr. Die Rotation deaktiviert diesen Input und stoppt ausstehende automatische Arbeit. Vorhandene Tickets und übernommene Merges bleiben unberührt.",
  monitoringCancelRotation: "Rotation abbrechen",
  monitoringConfirmRotation: "Schlüssel rotieren und deaktivieren",
  monitoringDetailsFallbackTitle: "Input-Details",
  monitoringDetailsSubtitle: "Aufgaben- & Webhook-Details",
  monitoringDetailDelegationHuman:
    "Vorbereitete Tickets erfordern menschliche Freigabe zur Umsetzung.",
  monitoringWhatToSend: "Was gesendet werden kann",
  monitoringPayloadHelp1:
    "Sende ein JSON-Objekt per POST an die private URL. Verwende eine stabile ID oder einen Fingerprint für wiederholte Zustellungen. Entferne Secrets und personenbezogene Daten vor dem Senden.",
  monitoringPayloadHelp2:
    "Natives Alert-JSON sowie OpenTelemetry-Traces (POST .../v1/traces über OTEL_EXPORTER_OTLP_ENDPOINT) werden ebenfalls akzeptiert. URL-Schlüssel gehören nicht in Logs oder Repositories.",
  monitoringRecentActivityAria: "Letzte Input-Aktivität",
  monitoringRecentRequestsTitle: "Letzte Anfragen",
  monitoringInputFallbackName: "Input",
  monitoringDeliveriesOne: "{{ count }} Zustellung",
  monitoringDeliveriesOther: "{{ count }} Zustellungen",
  monitoringNoAutoRetry: "Es wurde kein automatischer Modell-Wiederholungsversuch gestartet.",
  monitoringSecretAria: "Neue Webhook-URL",
  monitoringSecretRotatedTitle: "Neuer Schlüssel erstellt. Dein Input ist deaktiviert.",
  monitoringSecretReadyTitle: "Dein Input ist bereit für Anfragen",
  monitoringSecretCopyHelp:
    "Kopiere diese private URL in die Webhook-Einstellungen deines Senders. Der Schlüssel wird nur jetzt angezeigt.",
  monitoringWebhookUrlLabel: "Webhook- / OTLP-Basis-URL",
  monitoringOtelAria: "OpenTelemetry-Traces",
  monitoringCaptureOtelPayloads:
    "Redigierte Prompt- & Antworttexte aus OpenTelemetry-Traces erfassen",
  monitoringCaptureOtelPayloadsHelp:
    "Metadaten (Latenz, Tokens, Fehler, Modell, Version, Scores) werden immer erfasst. Aktiviere dies, um zusätzlich PII-redigierte Inhalte 14 Tage zu speichern und Prod-Traces per 1 Klick als Testfall ins Agents Studio zu übernehmen.",
  monitoringOtelEndpointHint:
    "OpenTelemetry (OTLP/HTTP JSON): Setze OTEL_EXPORTER_OTLP_ENDPOINT direkt auf diese URL — SDKs und OTel-Collectors senden automatisch an /v1/traces.",
  monitoringHideUrl: "URL verbergen",
  monitoringRevealUrl: "URL anzeigen",
  monitoringCopyUrlSuccess: "Webhook-URL kopiert. Halte sie vertraulich.",
  monitoringCopyUrlError: "Zeige die URL an und kopiere sie manuell.",
  monitoringSecretRotatedHelp:
    "Aktualisiere den Sender und bearbeite dann diesen Input, um ihn zu prüfen und zu aktivieren. Frühere Arbeit wird nicht fortgesetzt.",
  monitoringSecretReadyHelp:
    "Wartet auf die erste Anfrage. Das Erstellen eines Inputs ruft kein Modell auf – erst eingehende Anfragen tun das.",

  // Releases
  releaseStatePending: "In Warteschlange",
  releaseStateDispatching: "Wird gestartet",
  releaseStateRunning: "Artefakte werden erstellt",
  releaseStateChecking: "Artefakte werden geprüft",
  releaseStateUncertain: "Ergebnis unbestätigt",
  releaseStatusEnded: "Beendet · {{ status }}",
  releaseSectionAria: "Projekt-Releases",
  releaseIntro:
    "Veröffentliche versionierten Quellcode und Artefakte. Deployment und Betrieb bleiben bei deinen externen Systemen.",
  releaseRefreshBtn: "Releases aktualisieren",
  releaseLoadErrorWithCached: "{{ error }} Es werden die zuletzt bestätigten Daten angezeigt.",
  releaseDetailsUnavailable: "Release-Details sind nicht verfügbar.",
  releaseLoading: "Releases werden geladen…",
  releaseCurrentTitle: "Aktuelles Release",
  releaseNoReleasesYet: "Noch keine Releases",
  releaseLastPublishedRich: "Zuletzt veröffentlicht {{ version }}",
  releasePublishBtn: "Release veröffentlichen",
  releaseFactFromStaging: "Aus Staging",
  releaseNoCandidate: "Kein ausgelieferter Commit mit funktionierender Staging-Vorschau verfügbar.",
  releaseRefDeliveredCommit: "ausgelieferten Commit",
  releaseFactPublishes: "Veröffentlicht",
  releasePublishesSourceOnly: "Nur Quellcode. Kein Anwendungs-Image erforderlich.",
  releaseArtifactSource: "Quellcode",
  releaseArtifactImage: "Image",
  releaseArtifactChart: "Helm-Chart",
  releaseConfigErrorSuffix:
    "{{ error }} Korrigiere die Release-Konfiguration in einem geprüften Ticket.",
  releaseArtifactUnconfigured:
    "Für die Veröffentlichung von Artefakten müssen der Git-Server-Administrator und der verschlüsselte Zugangsdatenspeicher konfiguriert sein.",
  releaseDeveloperRequired: "Zum Veröffentlichen sind Entwicklerrechte erforderlich.",
  releaseSuggestedBumpsAria: "Vorgeschlagene Versionssprünge",
  releaseBumpPatch: "Patch {{ version }}",
  releaseBumpMinor: "Minor {{ version }}",
  releaseBumpMajor: "Major {{ version }}",
  releaseNotesLabel: "Release Notes",
  releaseNoNotes: "Keine Release Notes.",
  releaseActivePublicationWarning:
    "Eine Veröffentlichung im Release-Verlauf erfordert Aufmerksamkeit, bevor eine weitere gestartet werden kann.",
  releaseVersionHint:
    "Gib eine Version ein oder wähle eine aus, um die Veröffentlichung zu prüfen.",
  releaseReviewPublishBtn: "Veröffentlichung prüfen",
  releaseHistoryTitle: "Release-Verlauf",
  releaseHistoryEmpty: "Noch keine Veröffentlichungen. Deine erste Version erscheint hier.",
  releaseRowDetailsAria: "Details für {{ version }}",
  releaseDetailDialogTitle: "Release {{ version }}",
  releaseDetailDialogFallback: "Release-Details",
  releaseRefVersionCommit: "Commit von {{ version }}",
  releaseRefArtifactReference: "Referenz für {{ name }}",
  releaseRefArtifactChecksum: "Prüfsumme für {{ name }}",
  releaseOpenInGit: "Release in Git öffnen",
  releaseViewBuildLog: "Build-Log ansehen",
  releaseCheckOutcomeBtn: "Ergebnis prüfen",
  releaseEndAttemptBtn: "Versuch beenden",
  releaseCopyLabelAria: "{{ label }} kopieren",
  releaseConfirmPublishAria: "Veröffentlichung bestätigen",
  releaseConfirmPublishTitle: "{{ version }} veröffentlichen?",
  releaseRefCommit: "Release-Commit",
  releaseConfirmPublishWarning:
    "Externe Systeme können diese Version automatisch deployen. Kabiro wartet nicht auf sie und kann ihre Änderungen nicht rückgängig machen.",
  releaseRequestingPublish: "Veröffentlichung wird angefordert…",
  releasePublishVersionBtn: "Version {{ version }} veröffentlichen",
  releaseEditVersionBtn: "Version bearbeiten",
  releaseEndAttemptAria: "Veröffentlichungsversuch beenden",
  releaseEndAttemptTitle: "Diesen Versuch beenden?",
  releaseEndAttemptWarning:
    "Der Schreibzugriff wird widerrufen und die zugehörige Sandbox gestoppt. Bestehende Veröffentlichungen und externe Deployments werden nicht zurückgerollt. Verwende eine neue Version für einen weiteren Build.",
  releaseConfirmEndAttemptBtn: "Beenden bestätigen",
  releaseKeepAttemptBtn: "Versuch behalten",
  releaseNewCredentialAria: "Neue Maschinen-Zugangsdaten",
  releaseSaveCredentialTitle: "Diese Zugangsdaten jetzt speichern",
  releaseSaveCredentialDesc:
    "Dieses Token wird nur einmal angezeigt. Speichere es im Secret Store des Verbrauchers, nicht in einem Chat oder einer committeten Konfiguration.",
  releaseUsernameLabel: "Benutzername",
  releaseCopyUsernameAria: "Benutzername kopieren",
  releaseTokenUnavailable:
    "Das Token kann nicht erneut angezeigt werden. Rotiere diesen Zugriff, um neue Zugangsdaten zu erhalten.",
  releaseAccessTokenLabel: "Zugriffstoken",
  releaseHideToken: "Token verbergen",
  releaseShowToken: "Token anzeigen",
  releaseCopyTokenAria: "Zugriffstoken kopieren",
  releaseCredentialOperatorNote:
    "Chart-Lesezugriffe und Runtime-Image-Pulls benötigen Zugangsdaten in ihren jeweiligen Systemen. Der Betreiber konfiguriert beides.",
  releaseDismissCredentialBtn: "Zugangsdaten schließen",
  releaseRotateConfirmAria: "Lese-Zugangsdaten rotieren",
  releaseRotateConfirmTitle: "{{ name }} rotieren?",
  releaseRotateConfirmDesc:
    "Die alten Zugangsdaten funktionieren sofort nicht mehr. Externe Systeme können keine neuen Inhalte abrufen, bis du den Ersatz eingerichtet hast. Bereits heruntergeladene Inhalte bleiben verfügbar.",
  releaseConfirmRotationBtn: "Rotation bestätigen",
  releaseKeepCredentialBtn: "Zugangsdaten behalten",
  releaseRevokeConfirmAria: "Lese-Zugangsdaten widerrufen",
  releaseRevokeConfirmTitle: "{{ name }} widerrufen?",
  releaseRevokeConfirmDesc:
    "Externe Systeme, die diese Zugangsdaten verwenden, können keinen Quellcode und keine Artefakte mehr abrufen. Bereits heruntergeladene Inhalte können nicht zurückgeholt werden.",
  releaseConfirmRevocationBtn: "Widerruf bestätigen",
  releaseExternalAccessTitle: "Externer Zugriff",
  releaseExternalAccessDesc:
    "Gib einem externen System Lesezugriff auf dieses Projekt. Verwende für jeden Verbraucher eigene Zugangsdaten.",
  releaseAddReadAccessBtn: "Lesezugriff hinzufügen",
  releaseFactRepository: "Repository",
  releaseRefRepoUrl: "Repository-URL",
  releaseFactRegistry: "Registry",
  releaseRefRegistryUrl: "Registry-URL",
  releaseMachineAccessUnconfigured:
    "Maschinenzugriff erfordert den konfigurierten Forgejo-Administrator und den verschlüsselten Zugangsdatenspeicher.",
  releaseReadCredentialsTitle: "Lese-Zugangsdaten",
  releaseNoExternalAccess:
    "Noch kein externer Zugriff. Erstelle Zugangsdaten, sobald ein Verbraucher sie benötigt.",
  releaseScopeGit: "Repository-Lesezugriff",
  releaseScopePackages: "Paket-Lesezugriff",
  releaseGrantStateRevoking: "wird widerrufen",
  releaseGrantStateRevoked: "widerrufen",
  releaseGrantStateUncertain: "unklar",
  releaseRotateGrantAria: "{{ name }} rotieren",
  releaseRotateBtn: "Rotieren",
  releaseRevokeGrantAria: "{{ name }} widerrufen",
  releaseRevokeBtn: "Widerrufen",
  releaseCreateAccessTitle: "Lesezugriff erstellen",
  releaseAccessNameLabel: "Zugriffsname",
  releaseAccessNamePlaceholder: "Produktions-Image-Leser",
  releaseReadScopeLabel: "Lesebereich",
  releaseScopeOptionGit: "Projekt-Repository",
  releaseScopeOptionPackages: "Projekt-Pakete",
  releaseScopeGitHelp:
    "Liest den Quellcode dieses Projekts einschließlich aller Branches und der Historie.",
  releaseScopePackagesHelp: "Liest alle Pakete im privaten Registry-Namespace dieses Projekts.",

  // Repository mirrors
  mirrorNoAttempt: "Kein Versuch beobachtet",
  mirrorStatusNone: "Noch keine erfolgreiche Synchronisierung bestätigt.",
  mirrorStatusFailed: "Letzter Versuch fehlgeschlagen. Prüfe Zugriffs- und Schutzregeln des Ziels.",
  mirrorStatusSucceeded: "Letzter beobachteter Versuch erfolgreich.",
  mirrorTargetAria: "Mirror {{ url }}",
  mirrorFactLastAttempt: "Letzter Versuch",
  mirrorFactAfterPushes: "Nach Pushes",
  mirrorFactInterval: "Intervall",
  mirrorIntervalHourly: "Stündlich",
  mirrorFactBranches: "Branches",
  mirrorAllBranchesAndTags: "Alle Branches und Tags",
  mirrorRemoveBtn: "Mirror entfernen…",
  mirrorRemoveWarning:
    "Zukünftige Pushes an dieses Ziel werden gestoppt. Das externe Repository und sein Code werden nicht gelöscht.",
  mirrorKeepBtn: "Mirror behalten",
  mirrorAddFormTitle: "Mirror hinzufügen",
  mirrorAddFormDesc:
    "Erstelle zuerst ein privates, dediziertes Repository und deaktiviere dortige Automatisierungen. Verwende ein auf dieses Repository beschränktes Token mit Git-Schreibzugriff.",
  mirrorTargetUrlLabel: "Ziel-Git-URL",
  mirrorGitUsernameLabel: "Git-Benutzername",
  mirrorTokenHelp:
    "Wird in der internen Git-Repository-Konfiguration statt im verschlüsselten Secret-Speicher abgelegt. Verwende ein dediziertes, minimal berechtigtes Token und schütze Repository-Backups.",
  mirrorConfirmOverwrite:
    "Dieses Ziel ist ein dedizierter Mirror. Kabiro darf dessen Git-Refs überschreiben und löschen.",
  mirrorAddBtn: "Mirror hinzufügen",
  mirrorStatusUnavailable: "Mirror-Status ist nicht verfügbar.",
  mirrorOperationUnconfirmed: "Mirror-Vorgang ist unbestätigt.",
  mirrorConfiguredNotice:
    "Mirror konfiguriert. Nutze Jetzt synchronisieren, um die erste Übertragung zu bestätigen.",
  mirrorRemovedNotice: "Mirror entfernt. Das externe Repository wurde nicht gelöscht.",
  mirrorActionsAria: "Aktionen für Repository-Mirrors",
  mirrorSyncedNotice:
    "Der Git-Server hat die Synchronisierung der Mirror-Ziele dieses Projekts bestätigt.",
  mirrorSyncing: "Synchronisiert…",
  mirrorSyncNowBtn: "Jetzt synchronisieren",
  mirrorLoading: "Mirrors werden geladen…",
  mirrorRefreshToLoad: "Aktualisieren, um den Mirror-Status zu laden.",
  mirrorNoneConfigured: "Für dieses Projekt ist kein externer Mirror konfiguriert.",
  mirrorProjectsLoadError:
    "Projekte konnten nicht geladen werden. Prüfe deine Verbindung und versuche es erneut.",
  mirrorIntro1:
    "Kopiere gepushte Branches, Tags und die Historie in ein externes Git-Repository. Wird nach Pushes automatisch synchronisiert und stündlich geprüft.",
  mirrorIntro2:
    "Nur Git. Konten, Tickets, Secrets, Uploads und nicht gepushte Arbeit sind nicht enthalten. Änderungen und Löschungen werden ebenfalls auf den Mirror übertragen.",
  mirrorReloadProjectsBtn: "Projekte neu laden",
  mirrorLoadingProjects: "Projekte werden geladen…",
  mirrorNoProjects: "Erstelle zuerst ein Projekt, bevor du einen Mirror konfigurierst.",

  // Realtime sync & shared reads
  syncReadsUnavailable: "Gemeinsame Lesezugriffe sind nicht verfügbar",
  syncConnecting: "Verbindet mit gemeinsamen Updates…",
  syncLoadingWork: "Gemeinsame Arbeit wird geladen…",
  syncSessionExpired:
    "Deine Sitzung ist abgelaufen. Deine Entwürfe bleiben erhalten. Melde dich erneut an, um gemeinsame Arbeit zu synchronisieren.",
  syncOffline:
    "Du bist offline. Zwischengespeicherte Arbeit wird angezeigt, bis die Verbindung zurückkehrt.",
  syncInterrupted: "Gemeinsame Updates unterbrochen. Verbindung wird wiederhergestellt…",
  syncPartialReconnect:
    "Einige gemeinsame Daten verbinden sich erneut. Deine Entwürfe bleiben erhalten.",
  syncPaused: "Updates pausiert. Verbindung wird automatisch wiederhergestellt…",
  syncAriaLabel: "Sync für gemeinsame Arbeit",
  syncSignInAgainBtn: "Erneut anmelden",
};
