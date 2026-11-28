import { GoogleWorkspaceAdapter } from "./google-workspace.js";

const messages = await new GoogleWorkspaceAdapter().listMessages();
if (messages.length === 0) {
  console.log("No messages matched AGENTWARE_GMAIL_QUERY.");
} else {
  for (const message of messages) {
    console.log(`${message.id}\t${message.sender}\t${message.subject}`);
  }
}
