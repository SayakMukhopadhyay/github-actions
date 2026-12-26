/* eslint-disable @typescript-eslint/no-unused-vars */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  generateNotes,
  renderReleaseBody,
  run,
  validateGeneratedNotes,
  validateReleaseFacts,
  type DiagnosticEvent,
  type ReleaseFacts,
  type ResponseClient,
  type WorkloadIdentityClientOptions,
} from '../actions/create-release/src/index.ts';

const facts: ReleaseFacts = {
  schemaVersion: 1,
  repository: 'Owner/Project',
  serverUrl: 'https://github.example',
  tagName: 'charts/0.2.0',
  targetObject: 'a'.repeat(40),
  targetCommit: 'b'.repeat(40),
  previousTag: 'charts/0.1.0',
  previousObject: 'e'.repeat(40),
  commits: [
    { sha: 'c'.repeat(40), subject: 'Direct mainline change' },
    {
      sha: 'd'.repeat(40),
      subject: 'Treat [links](https://evil.example) and @mentions as text',
    },
  ],
  omittedCommitCount: 0,
};

function completedResponse(text: string): unknown {
  return {
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text }],
      },
    ],
    output_text: text,
  };
}

const githubOidcClaims = {
  iss: 'https://token.actions.githubusercontent.com',
  aud: 'openai-audience-value',
  sub: 'repo:Owner/Project:environment:production',
  repository: 'Owner/Project',
  environment: 'production',
  job_workflow_ref: 'Owner/Project/.github/workflows/release.yaml@refs/heads/main',
  workflow_ref: 'Owner/Project/.github/workflows/release.yaml@refs/heads/main',
  ref: 'refs/heads/main',
  sha: 'a'.repeat(40),
};
const githubOidcToken = `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify(githubOidcClaims)).toString('base64url')}.signature-secret`;

const releaseInputNames = [
  'openai-wif-audience',
  'openai-identity-provider-id',
  'openai-service-account-id',
  'context-file',
  'facts-file',
  'body-file',
] as const;
type ReleaseInputName = (typeof releaseInputNames)[number];

interface RunOptions {
  aliasRunnerTemp?: boolean;
  bodyInput?: string;
  contextInput?: string;
  factsContent?: string;
  factsInput?: string;
  modelError?: Error;
  modelResponse?: unknown;
  oidcError?: Error;
  oidcToken?: string;
  omitInput?: ReleaseInputName;
  precreateBody?: boolean;
  requestStatus?: number;
  requestUrl?: string;
  unsetRunnerTemp?: boolean;
}

interface RunResult {
  body: string | undefined;
  clientCreated: boolean;
  diagnostics: DiagnosticEvent[];
  exitCode: number | string | null | undefined;
  observedAudience: string;
  observedOptions: WorkloadIdentityClientOptions | undefined;
  observedToken: string;
  runnerTemp: string;
  stderr: string;
}

function inputEnvironmentName(name: ReleaseInputName): string {
  return `INPUT_${name.toUpperCase()}`;
}

async function exerciseRun(options: RunOptions = {}): Promise<RunResult> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'create-release-diagnostics-'));
  let runnerTemp = temporaryRoot;
  if (options.aliasRunnerTemp) {
    const canonicalRunnerTemp = join(temporaryRoot, 'canonical-runner-temp');
    runnerTemp = join(temporaryRoot, 'aliased-runner-temp');
    await mkdir(canonicalRunnerTemp);
    await symlink(canonicalRunnerTemp, runnerTemp, process.platform === 'win32' ? 'junction' : 'dir');
  }
  const sessionDirectory = join(runnerTemp, 'release-session');
  const contextPath = join(sessionDirectory, 'context.txt');
  const factsPath = join(sessionDirectory, 'facts.json');
  const bodyPath = join(sessionDirectory, 'body.md');
  const environmentNames = [...releaseInputNames.map(inputEnvironmentName), 'RUNNER_TEMP'];
  const previousEnvironment = new Map(
    environmentNames.map((name) => {
      return [name, process.env[name]];
    }),
  );
  const previousExitCode = process.exitCode;
  const originalStderrWrite = process.stderr.write.bind(process.stderr);

  let clientCreated = false;
  const diagnostics: DiagnosticEvent[] = [];
  let observedAudience = '';
  let observedOptions: WorkloadIdentityClientOptions | undefined;
  let observedToken = '';
  let stderr = '';

  try {
    await mkdir(sessionDirectory);
    await writeFile(contextPath, 'untrusted-context-secret-value', 'utf8');
    await writeFile(factsPath, options.factsContent ?? JSON.stringify(facts), 'utf8');
    if (options.precreateBody) {
      await writeFile(bodyPath, 'untrusted-existing-body-value', 'utf8');
    }

    for (const name of environmentNames) {
      delete process.env[name];
    }

    const inputValues: Record<ReleaseInputName, string> = {
      'openai-wif-audience': 'openai-audience-value',
      'openai-identity-provider-id': 'openai-provider-value',
      'openai-service-account-id': 'openai-service-account-value',
      'context-file': options.contextInput ?? contextPath,
      'facts-file': options.factsInput ?? factsPath,
      'body-file': options.bodyInput ?? bodyPath,
    };

    for (const name of releaseInputNames) {
      if (name !== options.omitInput) {
        process.env[inputEnvironmentName(name)] = inputValues[name];
      }
    }

    if (!options.unsetRunnerTemp) {
      process.env.RUNNER_TEMP = runnerTemp;
    }

    process.exitCode = undefined;
    process.stderr.write = (chunk: string | Uint8Array) => {
      stderr += chunk.toString();
      return true;
    };

    await run({
      clientFactory: (clientOptions) => {
        clientCreated = true;
        observedOptions = clientOptions;
        return {
          responses: {
            create: async () => {
              observedToken = await clientOptions.workloadIdentity.provider.getToken();
              if (options.requestUrl) {
                await clientOptions.fetch?.(options.requestUrl);
              }
              if (options.modelError) {
                throw options.modelError;
              }
              return (
                options.modelResponse ??
                completedResponse(
                  JSON.stringify({
                    description: 'This release improves delivery reliability.',
                    highlights: ['Handles important release paths safely'],
                  }),
                )
              );
            },
          },
        };
      },
      getIDToken: (audience) => {
        observedAudience = audience;
        if (options.oidcError) {
          return Promise.reject(options.oidcError);
        }
        return Promise.resolve(options.oidcToken ?? githubOidcToken);
      },
      fetch: () => {
        return Promise.resolve(new Response(null, { status: options.requestStatus ?? 200 }));
      },
      reportDiagnostic: (diagnostic) => {
        return diagnostics.push(diagnostic);
      },
    });

    return {
      body: process.exitCode === undefined ? await readFile(bodyPath, 'utf8') : undefined,
      clientCreated,
      diagnostics,
      exitCode: process.exitCode,
      observedAudience,
      observedOptions,
      observedToken,
      runnerTemp,
      stderr,
    };
  } finally {
    process.stderr.write = originalStderrWrite;

    for (const [name, value] of previousEnvironment) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }

    process.exitCode = previousExitCode;
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

function assertRedacted(result: RunResult): void {
  const diagnosticText = `${result.stderr}\n${JSON.stringify(result.diagnostics)}`;
  assert.doesNotMatch(
    diagnosticText,
    /openai-(?:provider|service-account)-value|signature-secret|untrusted|release-session|diagnostics-/u,
  );
  assert.ok(!diagnosticText.includes(result.runnerTemp));
}

void test('run reports safe diagnostics without changing action input lookup or exposing values', async (context) => {
  await context.test('the WIF inputs configure GitHub OIDC authentication without an API key', async () => {
    const result = await exerciseRun();

    assert.equal(result.exitCode, undefined);
    assert.equal(result.stderr, '');
    assert.equal(result.observedOptions?.apiKey, null);
    assert.equal(result.observedOptions?.workloadIdentity.identityProviderId, 'openai-provider-value');
    assert.equal(result.observedOptions?.workloadIdentity.serviceAccountId, 'openai-service-account-value');
    assert.equal(result.observedOptions?.workloadIdentity.provider.tokenType, 'jwt');
    assert.equal(result.observedAudience, 'openai-audience-value');
    assert.equal(result.observedToken, githubOidcToken);
    assert.deepEqual(result.diagnostics, [
      { stage: 'github-oidc-token', event: 'started' },
      { stage: 'github-oidc-token', event: 'claims', claims: githubOidcClaims },
      { stage: 'github-oidc-token', event: 'succeeded' },
      { stage: 'openai-response-validation', event: 'started' },
      { stage: 'openai-response-validation', event: 'succeeded' },
    ]);
    assert.match(result.body ?? '', /^This release improves delivery reliability\./u);
  });

  await context.test('canonicalizes an aliased RUNNER_TEMP before validating the body path', async () => {
    const result = await exerciseRun({ aliasRunnerTemp: true });

    assert.equal(result.exitCode, undefined);
    assert.equal(result.stderr, '');
    assert.match(result.body ?? '', /^This release improves delivery reliability\./u);
  });

  for (const input of releaseInputNames) {
    await context.test(`a missing ${input} input reports only its fixed label`, async () => {
      const result = await exerciseRun({ omitInput: input });

      assert.equal(result.clientCreated, false);
      assert.equal(result.exitCode, 1);
      assert.equal(
        result.stderr,
        `create-release: failed: category=input-validation reason=missing-required-input input=${input}\n`,
      );
      assertRedacted(result);
    });
  }

  await context.test('missing RUNNER_TEMP has a fixed reason', async () => {
    const result = await exerciseRun({ unsetRunnerTemp: true });

    assert.equal(result.clientCreated, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=input-validation reason=missing-runner-temp\n');
    assertRedacted(result);
  });

  await context.test('context path validation reports only the file role', async () => {
    const result = await exerciseRun({
      contextInput: join(tmpdir(), 'untrusted-context-secret-value-does-not-exist'),
    });

    assert.equal(result.clientCreated, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=input-file-validation reason=context-file\n');
    assertRedacted(result);
  });

  await context.test('facts path validation reports only the file role', async () => {
    const result = await exerciseRun({
      factsInput: join(tmpdir(), 'untrusted-facts-secret-value-does-not-exist'),
    });

    assert.equal(result.clientCreated, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=input-file-validation reason=facts-file\n');
    assertRedacted(result);
  });

  await context.test('body path validation reports only the file role', async () => {
    const result = await exerciseRun({
      bodyInput: join(tmpdir(), 'untrusted-body-secret-value.md'),
    });

    assert.equal(result.clientCreated, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=input-file-validation reason=body-file\n');
    assertRedacted(result);
  });

  await context.test('malformed release facts have one fixed safe reason', async () => {
    const result = await exerciseRun({ factsContent: '{"untrusted-facts-secret-value":' });

    assert.equal(result.clientCreated, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=release-facts-validation reason=invalid-facts\n');
    assertRedacted(result);
  });

  await context.test('structurally invalid release facts have the same fixed safe reason', async () => {
    const result = await exerciseRun({
      factsContent: JSON.stringify({ ...facts, repository: 'untrusted-facts-secret-value' }),
    });

    assert.equal(result.clientCreated, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=release-facts-validation reason=invalid-facts\n');
    assertRedacted(result);
  });

  await context.test('model failures expose neither the operation error nor supplied content', async () => {
    const result = await exerciseRun({
      modelError: new Error('github-oidc-token-value untrusted-context-secret-value model-output-secret-value'),
    });

    assert.equal(result.clientCreated, true);
    assert.equal(result.exitCode, 1);
    assert.equal(
      result.stderr,
      'create-release: failed: category=model-generation reason=openai-response-request-failed\n',
    );
    assertRedacted(result);
    assert.doesNotMatch(result.stderr, /model-output-secret-value/u);
  });

  await context.test('GitHub OIDC failures expose only their fixed stage-specific reason', async () => {
    const result = await exerciseRun({
      oidcError: new Error('github-oidc-token-value untrusted-context-secret-value'),
    });

    assert.equal(result.clientCreated, true);
    assert.equal(result.exitCode, 1);
    assert.equal(
      result.stderr,
      'create-release: failed: category=workload-identity reason=github-oidc-token-request-failed\n',
    );
    assert.deepEqual(result.diagnostics, [{ stage: 'github-oidc-token', event: 'started' }]);
    assertRedacted(result);
  });

  await context.test('malformed GitHub OIDC tokens stop before exchange without exposing the token', async () => {
    const result = await exerciseRun({ oidcToken: 'raw-oidc-token-secret' });

    assert.equal(result.clientCreated, true);
    assert.equal(result.exitCode, 1);
    assert.equal(
      result.stderr,
      'create-release: failed: category=workload-identity reason=github-oidc-token-invalid\n',
    );
    assert.equal(result.observedToken, '');
    assert.deepEqual(result.diagnostics, [{ stage: 'github-oidc-token', event: 'started' }]);
    assert.doesNotMatch(`${result.stderr}\n${JSON.stringify(result.diagnostics)}`, /raw-oidc-token-secret/u);
  });

  await context.test('OpenAI token exchange failures retain only the HTTP status and fixed reason', async () => {
    const result = await exerciseRun({
      requestUrl: 'https://auth.openai.com/oauth/token',
      requestStatus: 403,
      modelError: new Error('openai-service-account-value token-exchange-secret-value'),
    });

    assert.equal(result.exitCode, 1);
    assert.equal(
      result.stderr,
      'create-release: failed: category=workload-identity reason=openai-token-exchange-failed\n',
    );
    assert.deepEqual(result.diagnostics, [
      { stage: 'github-oidc-token', event: 'started' },
      { stage: 'github-oidc-token', event: 'claims', claims: githubOidcClaims },
      { stage: 'github-oidc-token', event: 'succeeded' },
      { stage: 'openai-token-exchange', event: 'started', attempt: 1 },
      { stage: 'openai-token-exchange', event: 'http-response', attempt: 1, httpStatus: 403 },
    ]);
    assertRedacted(result);
  });

  await context.test('OpenAI Responses request failures retain only the HTTP status and fixed reason', async () => {
    const result = await exerciseRun({
      requestUrl: 'https://api.openai.com/v1/responses',
      requestStatus: 429,
      modelError: new Error('untrusted-context-secret-value rate-limit-detail'),
    });

    assert.equal(result.exitCode, 1);
    assert.equal(
      result.stderr,
      'create-release: failed: category=model-generation reason=openai-response-request-failed\n',
    );
    assert.deepEqual(result.diagnostics.at(-1), {
      stage: 'openai-response-request',
      event: 'http-response',
      attempt: 1,
      httpStatus: 429,
    });
    assertRedacted(result);
  });

  await context.test('response validation failures expose only granular fixed reasons', async (validationContext) => {
    const cases = [
      {
        name: 'incomplete response',
        response: { status: 'incomplete', output: [], output_text: 'untrusted-model-output-secret-value' },
        reason: 'openai-response-incomplete',
      },
      {
        name: 'refusal',
        response: {
          status: 'completed',
          output_text: '{"description":"Valid","highlights":["Safe"]}',
          output: [
            { type: 'reasoning', id: 'reasoning-1', summary: [] },
            {
              type: 'message',
              content: [{ type: 'refusal', refusal: 'untrusted-model-output-secret-value' }],
            },
          ],
        },
        reason: 'openai-response-refused',
      },
      {
        name: 'missing output text',
        response: { status: 'completed', output: [] },
        reason: 'openai-response-output-text-missing',
      },
      {
        name: 'invalid JSON',
        response: completedResponse('untrusted-model-output-secret-value'),
        reason: 'openai-response-json-invalid',
      },
      {
        name: 'invalid generated notes',
        response: completedResponse(JSON.stringify({ description: 'untrusted-model-output-secret-value' })),
        reason: 'openai-response-notes-invalid',
      },
      {
        name: 'disallowed URL content',
        response: completedResponse(
          JSON.stringify({
            description: 'See https://untrusted-model-output-secret-value.example',
            highlights: ['Unsafe output'],
          }),
        ),
        reason: 'openai-response-url-or-uri-content-disallowed',
      },
    ] as const;

    for (const failureCase of cases) {
      await validationContext.test(failureCase.name, async () => {
        const result = await exerciseRun({ modelResponse: failureCase.response });

        assert.equal(result.exitCode, 1);
        assert.equal(result.stderr, `create-release: failed: category=model-generation reason=${failureCase.reason}\n`);
        assert.deepEqual(result.diagnostics.at(-1), {
          stage: 'openai-response-validation',
          event: 'started',
        });
        assertRedacted(result);
      });
    }
  });

  await context.test('rendering failures expose only their operation category', async () => {
    const result = await exerciseRun({ factsContent: JSON.stringify({ ...facts, tagName: '\ud800' }) });

    assert.equal(result.clientCreated, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=rendering reason=operation-failed\n');
    assertRedacted(result);
  });

  await context.test('output write failures expose only their operation category', async () => {
    const result = await exerciseRun({ precreateBody: true });

    assert.equal(result.clientCreated, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'create-release: failed: category=output-write reason=operation-failed\n');
    assertRedacted(result);
  });
});

void test('consumer composite scopes the GitHub token away from WIF generation', async () => {
  const metadata = await readFile(new URL('../create-release/action.yaml', import.meta.url), 'utf8');

  const contextStep = metadata.slice(metadata.indexOf('- id: context'), metadata.indexOf('- id: preflight'));
  const preflightStep = metadata.slice(
    metadata.indexOf('- id: preflight'),
    metadata.indexOf('- name: Generate and render'),
  );
  const generatorStep = metadata.slice(
    metadata.indexOf('- name: Generate and render'),
    metadata.indexOf('- id: publish'),
  );
  const publisherStep = metadata.slice(metadata.indexOf('- id: publish'));
  const cleanupStep = metadata.slice(metadata.indexOf('- name: Clean up release session'));

  assert.doesNotMatch(
    contextStep,
    /inputs\.(?:token|openai-(?:wif-audience|identity-provider-id|service-account-id))/u,
  );
  assert.match(contextStep, /INPUT_PATHSPECS: \$\{\{ inputs\.pathspecs \}\}/u);
  assert.match(preflightStep, /inputs\.token/u);
  assert.match(preflightStep, /INPUT_MAKE_LATEST: \$\{\{ inputs\.make-latest \}\}/u);
  assert.doesNotMatch(preflightStep, /inputs\.openai-(?:wif-audience|identity-provider-id|service-account-id)/u);
  assert.match(generatorStep, /inputs\.openai-wif-audience/u);
  assert.match(generatorStep, /inputs\.openai-identity-provider-id/u);
  assert.match(generatorStep, /inputs\.openai-service-account-id/u);
  assert.doesNotMatch(generatorStep, /openai-api-key|OPENAI_API_KEY/u);
  assert.doesNotMatch(generatorStep, /inputs\.token/u);
  assert.match(publisherStep, /inputs\.token/u);
  assert.match(publisherStep, /INPUT_MAKE_LATEST: \$\{\{ inputs\.make-latest \}\}/u);
  assert.doesNotMatch(publisherStep, /inputs\.openai-(?:wif-audience|identity-provider-id|service-account-id)/u);
  assert.match(cleanupStep, /if: always\(\)/u);
  assert.match(cleanupStep, /steps\.context\.outputs\.session-directory/u);
  assert.doesNotMatch(
    cleanupStep,
    /inputs\.(?:token|openai-(?:wif-audience|identity-provider-id|service-account-id))/u,
  );
  assert.match(metadata, /fetch-depth: 0/u);
  assert.match(metadata, /fetch-tags: true/u);
});

void test('create-release TypeScript never invokes external commands', async () => {
  const source = await readFile(new URL('../actions/create-release/src/openai.ts', import.meta.url), 'utf8');

  assert.doesNotMatch(source, /node:child_process|\bexec(?:File|Sync)?\b|\bspawn(?:Sync)?\b/u);
});
