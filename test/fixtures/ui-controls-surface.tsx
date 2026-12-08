import { render } from "@solidjs/web";
import { createSignal } from "solid-js";
import { isDesktopBackgroundKey } from "#domain/interface/background";
import "../../apps/kabiro/src/app/styles/tokens.css";
import "../../apps/kabiro/src/app/styles/style.css";
import "./ui-controls.css";
import "@fontsource-variable/inter";
import "@fontsource/sansita/400-italic.css";
import { Button } from "../../apps/kabiro/src/app/ui/button";
import { Checkbox } from "../../apps/kabiro/src/app/ui/checkbox";
import { Input, Textarea } from "../../apps/kabiro/src/app/ui/input";
import { ChoiceSelect } from "../../apps/kabiro/src/app/ui/select";

// Deliberately no ActionBar or feature stylesheet. A bare workspace action
// must have the same appearance before and after another feature is loaded.
function Controls() {
  const [notice, setNotice] = createSignal("No action taken.");
  const [delivery, setDelivery] = createSignal("human");
  const parameters = new URLSearchParams(location.search);
  const requested = parameters.get("background");
  return (
    <main
      class={`control-catalog${parameters.has("desktop") ? " kabiro-desktop" : ""}`}
      data-background={isDesktopBackgroundKey(requested) ? requested : "seaport-at-sunrise"}
    >
      <header>
        <h1>Kabiro controls</h1>
        <p>Shared controls and their states. These examples commission no work.</p>
      </header>
      <section aria-label="Actions">
        <h2>Actions</h2>
        <div class="control-actions">
          <Button class="workspace-action" onClick={() => setNotice("Cancelled.")}>
            Cancel
          </Button>
          <Button
            class="workspace-action"
            data-primary="true"
            onClick={() => setNotice("Draft saved in this fixture.")}
          >
            Save draft
          </Button>
          <Button class="quiet-button">Inspect</Button>
          <Button class="primary-button">Run check</Button>
          <Button class="danger-button">Delete draft</Button>
          <Button class="workspace-action" disabled>
            Unavailable
          </Button>
          <Button class="workspace-action" disabled aria-busy="true">
            Saving…
          </Button>
        </div>
        <p role="status">{notice()}</p>
      </section>
      <section aria-label="Form controls">
        <h2>Form controls</h2>
        <div class="control-catalog-fields">
          <label class="control-field">
            Project name
            <Input placeholder="Billing" />
          </label>
          <div class="control-field">
            <label for="control-delivery-mode">Delivery mode</label>
            <ChoiceSelect
              id="control-delivery-mode"
              value={delivery()}
              options={[
                { value: "human", label: "Human approval" },
                { value: "automatic", label: "Automatic delivery" },
              ]}
              onChange={setDelivery}
            />
          </div>
          <div class="control-field">
            <label for="control-unavailable-selection">Unavailable selection</label>
            <ChoiceSelect
              id="control-unavailable-selection"
              value="human"
              disabled
              options={[{ value: "human", label: "Human approval" }]}
            />
          </div>
          <div class="control-field">
            <label for="control-required-name">Required name</label>
            <Input
              id="control-required-name"
              aria-invalid="true"
              aria-describedby="control-name-error"
            />
            <small id="control-name-error" class="error">
              Enter a Project name.
            </small>
          </div>
          <label class="control-field control-catalog-description">
            Description
            <Textarea placeholder="Describe the approved outcome." />
          </label>
        </div>
        <label class="control-check">
          <Checkbox />
          Keep the existing Project permissions when delivering an approved change.
        </label>
        <output aria-label="Selected delivery mode">{delivery()}</output>
      </section>
    </main>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Shared controls fixture root is missing");
render(() => <Controls />, root);
