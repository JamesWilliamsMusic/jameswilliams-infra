import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { InfraStack } from '../../lib/infra-stack';
import { EnvironmentConfig } from '../../lib/config';

const devConfig: EnvironmentConfig = {
  envName: 'dev',
  account: '123456789012',
  region: 'us-east-1',
  lambdaMemorySize: 512,
  lambdaTimeout: 30,
};

describe('Lambda Function', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const stack = new InfraStack(app, 'TestStack', {
      env: { account: devConfig.account, region: devConfig.region },
      config: devConfig,
    });
    template = Template.fromStack(stack);
  });

  test('Lambda function exists with Docker image configuration', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      PackageType: 'Image',
    });
  });

  test('memory size matches environment config', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      MemorySize: 512,
    });
  });

  test('timeout matches environment config', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Timeout: 30,
    });
  });

  test('IAM role has ECR pull permissions', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith([
              'ecr:GetDownloadUrlForLayer',
              'ecr:BatchGetImage',
              'ecr:GetAuthorizationToken',
            ]),
            Effect: 'Allow',
          }),
        ]),
      },
    });
  });

  test('Lambda has environment variables for Webiny', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          NODE_ENV: 'production',
          WEBINY_API_URL: '{{resolve:ssm:/jameswilliams/dev/webiny/api-url}}',
          WEBINY_API_TOKEN: '{{resolve:secretsmanager:jameswilliams/dev/webiny/api-token:SecretString}}',
        }),
      },
    });
  });
});

test('production stack preserves web runtime configuration across CDK deployments', () => {
  const stack = new InfraStack(new cdk.App(), 'Production', {
    env: { account: devConfig.account, region: 'ap-southeast-2' },
    config: { ...devConfig, envName: 'prod', region: 'ap-southeast-2' },
  });
  const functions = Template.fromStack(stack).findResources('AWS::Lambda::Function');
  const runtime = Object.values(functions).find(f => f.Properties.PackageType === 'Image')!;
  const settings = runtime.Properties.Environment.Variables;
  expect(Object.keys(settings)).toHaveLength(15);
  expect(settings.CONTACT_RECIPIENT_EMAIL).toBe('{{resolve:ssm:/jameswilliams/prod/ses/contact-recipient-email}}');
  expect(settings.WEBINY_API_TOKEN).toMatch(/^\{\{resolve:secretsmanager:/);
  expect(settings.RECAPTCHA_SECRET_KEY).toMatch(/^\{\{resolve:secretsmanager:/);
  expect(Object.values(settings)).not.toContain('');
});
