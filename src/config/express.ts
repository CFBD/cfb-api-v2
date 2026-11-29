import { Application, NextFunction, Request, Response } from 'express';
import swaggerUi from 'swagger-ui-express';

import bodyParser from 'body-parser';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import cors from 'cors';
import middlewares from './middleware';
import * as Sentry from '@sentry/node';

import { RegisterRoutes } from '../../build/routes';
import spec from '../../build/swagger.json';
import { registerDocumentation } from './documentation';
import errorHandler from './errors';
import { previewResponseHeaders } from './middleware/previewResponses';
import { updateQuotas } from './middleware/quotas';
import { validateServicePrincipalConfiguration } from './servicePrincipals';

export const configureServer = async (
  app: Application,
): Promise<Application> => {
  validateServicePrincipalConfiguration();
  app.enable('trust proxy');

  app.use(Sentry.Handlers.requestHandler());

  app.use(
    helmet({
      contentSecurityPolicy: false,
    }),
  );

  app.use(previewResponseHeaders);
  app.use(cookieParser());
  app.use(bodyParser.json());
  app.use(
    bodyParser.urlencoded({
      extended: true,
    }),
  );

  app.use(Sentry.Handlers.errorHandler());

  app.use(middlewares.cors);
  if (process.env.PAUSE_ADVANCED_SEASON_STATS === 'true') {
    app.get('/stats/season/advanced', (_req, res) => {
      res.set('Retry-After', '60');
      res.set('Cache-Control', 'no-store');
      res.status(503).json({ message: 'Advanced season stats are paused.' });
    });
  }
  app.use(updateQuotas);

  RegisterRoutes(app);

  app.use(errorHandler);

  app.get('/api-docs.json', cors(), (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(spec);
  });

  app.use(
    '/swagger',
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      next();
    },
    swaggerUi.serveFiles(spec),
    swaggerUi.setup(spec),
  );

  registerDocumentation(app);

  return app;
};
