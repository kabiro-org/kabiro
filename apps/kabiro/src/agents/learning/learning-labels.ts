import { type TranslationKey, t } from "../../app/i18n/client";

const LABELS: Record<string, Record<string, TranslationKey>> = {
  targetScope: {
    system: "knowledge.learningScopeKabiroWide",
    project: "common.project",
  },
  appScope: { system: "common.brandName", project: "common.project" },
  editEffect: {
    skill: "knowledge.learningEditEffectSkill",
    knowledge: "knowledge.learningEditEffectKnowledge",
  },
  targetKind: {
    guardrail: "knowledge.learningTargetGuardrail",
    skill: "knowledge.learningTargetSkill",
    knowledge: "common.wiki",
    input: "knowledge.learningTargetInput",
    tests: "common.tests",
    ci: "knowledge.learningTargetCi",
    instructions: "knowledge.learningTargetInstructions",
    "kabiro-defect": "knowledge.learningTargetKabiroDefect",
  },
  targetField: {
    instructions: "common.instructions",
    description: "common.description",
    body: "knowledge.learningFieldBody",
  },
  reviewState: {
    running: "common.chatActivityRunning",
    completed: "common.chatActivityGroupCompleted",
    failed: "common.chatActivityFailed",
  },
  activity: {
    research: "common.research",
    requirements: "common.requirements",
    coding: "common.coding",
    wiki: "common.wiki",
    setup: "knowledge.learningActivitySetup",
    input: "knowledge.learningTargetInput",
    "project-message": "knowledge.learningActivityProjectMessage",
    "project-answer": "knowledge.learningActivityProjectAnswer",
    "change-start": "knowledge.learningActivityChangeStart",
    "change-prompt": "knowledge.learningActivityChangePrompt",
    "change-repair": "knowledge.learningActivityChangeRepair",
    "change-review": "knowledge.learningActivityChangeReview",
  },
  outcome: {
    completed: "common.chatActivityGroupCompleted",
    failed: "common.chatActivityFailed",
    interrupted: "common.chatActivityInterrupted",
    unknown: "common.unknown",
  },
  fulfillment: {
    supported: "knowledge.learningSupported",
    problem: "knowledge.learningProblem",
    unknown: "knowledge.learningInsufficientEvidence",
  },
  evidenceKind: {
    task: "common.task",
    outcome: "common.outcome",
    artifact: "knowledge.learningEvidenceKindArtifact",
    feedback: "common.feedback",
    configuration: "knowledge.learningEvidenceKindConfiguration",
  },
  verification: {
    supported: "knowledge.learningVerificationSupported",
    problem: "knowledge.learningVerificationProblem",
  },
};

export const labelFor = (
  group: string,
  value: string | null | undefined,
  fallbackKey?: TranslationKey,
) => {
  const table = LABELS[group];
  const key = table && value && Object.hasOwn(table, value) ? table[value] : fallbackKey;
  return key ? t(key) : (value ?? "");
};
