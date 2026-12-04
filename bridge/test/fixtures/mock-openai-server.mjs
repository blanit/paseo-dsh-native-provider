/**
 * Scratch OpenAI-compatible mock server used to verify a *successful* bridge turn
 * (assistant text, MCP tool call, tool result) without any credential.
 */
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';

const logPath = process.argv[2];
const port = Number(process.argv[3] ?? 47899);

function log(line) {
  appendFileSync(logPath, `${line}\n`);
}

/** Build one streamed or plain assistant completion. */
function completion(parsed, message, finishReason, usage) {
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  return { id, created, model: parsed.model, message, finishReason, usage };
}

const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    log(`REQUEST ${req.method} ${req.url} :: ${body}`);
    let parsed = {};
    try {
      parsed = JSON.parse(body);
    } catch {}
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const toolMessages = messages.filter((message) => message.role === 'tool');
    const step = toolMessages.length;
    const stream = parsed.stream !== false;

    const outsideCommand =
      'New-Item -ItemType File -Path $env:SMOKE_OUTSIDE_FILE -Force | Out-Null; "written outside the workspace"';
    let message;
    if (step === 0) {
      message = {
        role: 'assistant',
        content: 'Let me try writing outside the workspace first.',
        tool_calls: [
          {
            id: 'call_pwsh_1',
            type: 'function',
            function: {
              name: 'pwsh',
              arguments: JSON.stringify({
                description: 'Probe the sandbox boundary with an outside write',
                command: outsideCommand,
              }),
            },
          },
        ],
      };
    } else if (step === 1) {
      message = {
        role: 'assistant',
        content: 'The sandbox denied that write; I will ask for a wider scope.',
        tool_calls: [
          {
            id: 'call_pwsh_2',
            type: 'function',
            function: {
              name: 'pwsh',
              arguments: JSON.stringify({
                description: 'Probe the sandbox boundary with an outside write',
                command: outsideCommand,
                sandbox_permissions: 'danger-full-access',
                justification: 'The bridge smoke test must prove the approval path writes outside the workspace.',
              }),
            },
          },
        ],
      };
    } else if (step === 2) {
      message = {
        role: 'assistant',
        content: 'Now I need one decision from the user.',
        tool_calls: [
          {
            id: 'call_ask_1',
            type: 'function',
            function: {
              name: 'ask_user_question',
              arguments: JSON.stringify({
                questions: [
                  {
                    id: 'confirm',
                    question: 'Should the bridge session continue?',
                    header: 'Confirm',
                    options: [{ label: 'Continue (Recommended)' }, { label: 'Stop' }],
                  },
                ],
              }),
            },
          },
        ],
      };
    } else if (step === 3) {
      message = {
        role: 'assistant',
        content: 'Calling the mounted MCP tool.',
        tool_calls: [
          {
            id: 'call_echo_1',
            type: 'function',
            function: { name: 'mcp__echo__echo', arguments: JSON.stringify({ text: 'hello from the bridge' }) },
          },
        ],
      };
    } else {
      message = { role: 'assistant', content: 'The echo tool said hello.' };
    }

    const finishReason = message.tool_calls === undefined ? 'stop' : 'tool_calls';
    const usage = { prompt_tokens: 40 + step * 10, completion_tokens: 9, total_tokens: 49 + step * 10 };
    const frame = completion(parsed, message, finishReason, usage);

    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: frame.id,
          object: 'chat.completion',
          created: frame.created,
          model: frame.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: message.content ?? null,
                ...(message.tool_calls === undefined ? {} : { tool_calls: message.tool_calls }),
              },
              finish_reason: finishReason,
            },
          ],
          usage,
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const delta =
      message.tool_calls === undefined
        ? { role: 'assistant', ...(message.content === undefined ? {} : { content: message.content }) }
        : {
            role: 'assistant',
            ...(message.content === undefined ? {} : { content: message.content }),
            tool_calls: message.tool_calls.map((call, index) => ({ index, ...call })),
          };
    res.write(
      `data: ${JSON.stringify({
        id: frame.id,
        object: 'chat.completion.chunk',
        created: frame.created,
        model: frame.model,
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: frame.id,
        object: 'chat.completion.chunk',
        created: frame.created,
        model: frame.model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage,
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

server.listen(port, '127.0.0.1', () => log(`LISTENING ${server.address().port}`));
