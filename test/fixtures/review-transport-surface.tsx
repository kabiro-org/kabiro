import { render } from "@solidjs/web";
import { ReviewPanel } from "../../apps/kabiro/src/review/panel";
import "../../apps/kabiro/src/tokens.css";
import "../../apps/kabiro/src/style.css";
import { fixtureValue } from "./value";

render(
  () => (
    <main>
      <h1>Review transport fixture</h1>
      <ReviewPanel
        changeID="10000000-0000-4000-8000-000000000003"
        userID="10000000-0000-4000-8000-000000000006"
        canDevelop
        active
      />
    </main>
  ),
  fixtureValue(document.getElementById("root"), 'document.getElementById("root")'),
);
