import { GoogleWorkspaceAdapter } from "./google-workspace.js";

const messages = await new GoogleWorkspaceAdapter().listMessages();
if (messages.length === 0) {
  console.log("No messages matched MAVERICK_GMAIL_QUERY.");
} else {
  for (const message of messages) {
    console.log(`${message.id}\t${message.sender}\t${message.subject}`);
  }
}
