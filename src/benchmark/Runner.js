import { AgentController } from '../agent/Controller.js';
import { DockerSandbox } from '../sandbox/Docker.js';
import { TelemetryLogger } from '../telemetry/Logger.js';
import { Reporter } from './Reporter.js';
import { Metrics } from './Metrics.js';
import { randomBytes } from 'crypto';
import chalk from 'chalk';

/**
 * Benchmark exit-code policy: partial verified success (e.g. 3/5) exits 0
 * even if other cases crashed; zero verified repairs where at least one
 * case crashed (e.g. Docker unavailable) exits nonzero so CI cannot
 * mistake a crashed run for a pass. Zero verified with no crash (the
 * agent genuinely failed every case) keeps exit 0 — the report carries
 * the result.
 */
export function benchmarkExitCode(results) {
  if (!Array.isArray(results) || results.length === 0) return 1;
  const verified = results.filter((r) => r.finalStatus === 'SUCCESS').length;
  if (verified > 0) return 0;
  return results.some((r) => r.finalStatus === 'CRASH') ? 1 : 0;
}

export class BenchmarkRunner {
  static async evaluate(cases, selectedCaseId = null, createSpinner, stopSpinner, options = {}) {
    const runId = randomBytes(4).toString('hex');
    const results = [];
    const allowNetwork = Boolean(options.allowNetwork);
    
    const casesToRun = selectedCaseId 
      ? { [selectedCaseId]: cases[selectedCaseId] } 
      : cases;
      
    if (selectedCaseId && !cases[selectedCaseId]) {
      throw new Error(`Unknown case: ${selectedCaseId}`);
    }

    for (const [caseId, caseDef] of Object.entries(casesToRun)) {
      console.log(chalk.bold(`\nEvaluating ${caseId}...`));
      
      const spinner = createSpinner ? createSpinner(`Initializing sandbox for ${caseId}...`) : null;
      
      const sandbox = new DockerSandbox({
        name: `benchmark-${runId}-${caseId.toLowerCase()}`,
        allowNetwork,
      });
      try {
        await sandbox.start();
        for (const cmd of caseDef.setup) {
          await sandbox.executeHostCommand(cmd);
        }
        if (spinner) spinner.text = `Agent investigating ${caseId}...`;
        
        const controller = new AgentController({
          maxIterations: 15,
          SandboxClass: class extends DockerSandbox {
            constructor(options) { super(options); }
            async start() { }
            async stop() { }
            async execute(cmd, timeout) { return sandbox.execute(cmd, timeout); }
            async executeArgs(script, args, timeout) { return sandbox.executeArgs(script, args, timeout); }
          }
        });
        
        const result = await controller.run({
          initialFailure: caseDef.initialFailure,
          projectContext: caseDef.projectContext || `Benchmark case ${caseId}`,
          sandboxName: sandbox.name,
          verifierConfig: caseDef.verifierConfig
        });
        
        result.project = caseId;
        
        // Save individual trajectory
        const logger = new TelemetryLogger();
        await logger.save(result);
        
        results.push(result);
        
        if (spinner) {
          stopSpinner(
            spinner, 
            result.finalStatus === 'SUCCESS', 
            `${caseId}: ${result.finalStatus === 'SUCCESS' ? 'Repaired' : 'Failed'} (${result.iterations} iter, ${((result.durationMs || 0)/1000).toFixed(1)}s)`
          );
        } else {
          console.log(`${caseId}: ${result.finalStatus === 'SUCCESS' ? 'Repaired' : 'Failed'} (${result.iterations} iter, ${((result.durationMs || 0)/1000).toFixed(1)}s)`);
        }
      } catch (e) {
        if (spinner) stopSpinner(spinner, false, `${caseId} crashed: ${e.message}`);
        else console.error(`${caseId} crashed:`, e);
        
        // Push a failed result so the benchmark doesn't stop, but accurately reflects the failure
        results.push({
          project: caseId,
          finalStatus: 'CRASH',
          durationMs: 0,
          iterations: 0,
          validToolCalls: 0,
          invalidToolCalls: 0
        });
      } finally {
        if (spinner) spinner.text = `Cleaning up sandbox for ${caseId}...`;
        await sandbox.stop().catch(console.error);
        if (spinner) stopSpinner(spinner, true, '');
      }
    }

    console.log('\nGenerating benchmark report...');
    const metrics = Metrics.calculate(results);
    let reportOutput = Reporter.generateTerminalReport(results, metrics, runId);
    const reportPaths = await Reporter.saveReports(results, metrics, runId);
    reportOutput += `\nReport written to: ${reportPaths.jsonPath}\nHuman-readable report: ${reportPaths.mdPath}`;

    return {
      report: reportOutput,
      exitCode: benchmarkExitCode(results),
      results,
      metrics,
      reportPaths,
    };
  }
}
