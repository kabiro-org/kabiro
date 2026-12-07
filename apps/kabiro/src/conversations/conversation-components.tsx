import { createMemo, Match, Switch } from "solid-js";
import type { InterviewAnswer, InterviewQuestion } from "#domain/conversation/conversation";
import type { ConversationEntry } from "#domain/conversation/conversation-view";
import { ConversationMessageBubble, MARKDOWN_BODY_CLASS } from "./conversation-message-parts";
import { ConversationProposalCard } from "./conversation-proposal-card";
import type { SpecProposalSnapshot } from "./conversation-proposal-diff";
import { ConversationQuestionCard, conversationQuestion } from "./conversation-questions";
import { ChangeAgentActivityGroup, ChangeAgentMessage } from "./conversation-tool-cards";

export { ChangeAgentActivityGroup, ChangeAgentMessage, conversationQuestion, MARKDOWN_BODY_CLASS };

export function ConversationEntryCard(props: {
  entry: ConversationEntry;
  grouped?: boolean | undefined;
  answered: boolean;
  answerSummary: string | undefined;
  requirementApproved: boolean;
  requirementCurrent: boolean;
  previousRequirement?: SpecProposalSnapshot | undefined;
  canAnswer: boolean;
  pending: boolean;
  initialAnswer: InterviewAnswer | undefined;
  answerStorageKey: string;
  onAnswer(event: SubmitEvent, question: InterviewQuestion): void;
  onQuickAnswer?:
    | ((
        question: InterviewQuestion,
        answer: { selectedOptionIds: string[]; customText: string },
      ) => void)
    | undefined;
  onRequestCustomReply?:
    | ((question: InterviewQuestion, selectedOptionIds: string[]) => void)
    | undefined;
  onResume(): void;
  requirementVisible: boolean;
  onReviewRequirements(): void;
  onCitation(citation: ConversationEntry["citations"][number]): void;
}) {
  const question = createMemo(() =>
    props.entry.kind === "question" ? conversationQuestion(props.entry) : undefined,
  );
  return (
    <Switch
      fallback={
        <ConversationMessageBubble
          entry={props.entry}
          grouped={props.grouped}
          onCitation={props.onCitation}
        />
      }
    >
      <Match when={question()}>
        {(currentQuestion) => (
          <ConversationQuestionCard
            entry={props.entry}
            question={currentQuestion()}
            answered={props.answered}
            answerSummary={props.answerSummary}
            canAnswer={props.canAnswer}
            pending={props.pending}
            initialAnswer={props.initialAnswer}
            answerStorageKey={props.answerStorageKey}
            onAnswer={props.onAnswer}
            onQuickAnswer={props.onQuickAnswer}
            onRequestCustomReply={props.onRequestCustomReply}
            onResume={props.onResume}
            onCitation={props.onCitation}
          />
        )}
      </Match>
      <Match when={props.entry.kind === "requirement"}>
        <ConversationProposalCard
          entry={props.entry}
          grouped={props.grouped}
          requirementApproved={props.requirementApproved}
          requirementCurrent={props.requirementCurrent}
          previousRequirement={props.previousRequirement}
          pending={props.pending}
          requirementVisible={props.requirementVisible}
          onReviewRequirements={props.onReviewRequirements}
        />
      </Match>
    </Switch>
  );
}
