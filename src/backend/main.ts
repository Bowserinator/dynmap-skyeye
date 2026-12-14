import path from 'node:path';
import { loadConfigFile } from './config/loader';
import { SkyeyeRuntime } from './ingest/runner';

async function main(): Promise<void> {
  const configPath = process.env.SKYEYE_CONFIG
    ? path.resolve(process.env.SKYEYE_CONFIG)
    : path.resolve(process.cwd(), 'config.yaml');

  const config = loadConfigFile(configPath);
  const runtime = new SkyeyeRuntime(config);

  const detachSignals = runtime.shutdownManager.attachProcessSignals((code) => {
    process.exit(code);
  });

  runtime.logger.info(
    {
      url: config.server.url,
      dbPath: config.db.db_path,
      imagePath: config.db.image_path,
      apiHost: config.frontend.host,
      apiPort: config.frontend.port,
    },
    'Starting Dynmap Skyeye'
  );

  try {
    await runtime.start({ withApiServer: true });
  } catch (err) {
    runtime.logger.error({ err }, 'Fatal error starting Skyeye runtime');
    detachSignals();
    await runtime.stop();
    process.exit(1);
  }
}

void main();
