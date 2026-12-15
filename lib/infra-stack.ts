import * as cdk from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwIntegrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget } from 'aws-cdk-lib/aws-route53-targets';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as path from 'path';
import { Construct } from 'constructs';
import { EnvironmentConfig } from './config';

export interface InfraStackProps extends cdk.StackProps {
  config: EnvironmentConfig;
  certificate?: acm.ICertificate;
}

export class InfraStack extends cdk.Stack {
  public readonly repository: ecr.Repository;
  public readonly lambdaFunction: lambda.DockerImageFunction;
  public readonly httpApi: apigw.HttpApi;
  public readonly distribution: cloudfront.Distribution;
  public readonly userPool: cognito.UserPool;

  constructor(scope: Construct, id: string, props: InfraStackProps) {
    super(scope, id, props);

    const { config } = props;
    const prefix = `${config.envName}-music-portfolio`;

    // --- ECR Repository (for CI pushes) ---
    this.repository = new ecr.Repository(this, 'EcrRepository', {
      repositoryName: prefix,
      imageScanOnPush: true,
      lifecycleRules: [
        {
          maxImageCount: 10,
          description: 'Retain only the 10 most recent images',
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Grant Lambda service pull access on the ECR repo
    this.repository.addToResourcePolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      principals: [new iam.ServicePrincipal('lambda.amazonaws.com')],
      actions: [
        'ecr:GetDownloadUrlForLayer',
        'ecr:BatchGetImage',
      ],
    }));

    // --- Lambda Function ---
    // Uses a placeholder image built from ./placeholder/ on first deploy.
    // CI will update the function code to the real app image later.
    const lambdaRole = new iam.Role(this, 'LambdaExecutionRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    // Allow the Lambda role to pull images from ECR
    lambdaRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: [
        'ecr:GetDownloadUrlForLayer',
        'ecr:BatchGetImage',
        'ecr:GetAuthorizationToken',
      ],
      resources: ['*'],
    }));

    this.lambdaFunction = new lambda.DockerImageFunction(this, 'LambdaFunction', {
      functionName: `${prefix}-fn`,
      code: lambda.DockerImageCode.fromImageAsset(
        path.join(__dirname, '..', 'placeholder'),
        { platform: cdk.aws_ecr_assets.Platform.LINUX_AMD64 }
      ),
      memorySize: config.lambdaMemorySize,
      timeout: cdk.Duration.seconds(config.lambdaTimeout),
      role: lambdaRole,
      // Match the web deployment so a stack update does not discard runtime settings.
      environment: {
        NODE_ENV: 'production',
        COGNITO_REGION: config.region,
        COOKIE_SECURE: 'true',
        WEBINY_API_URL: `{{resolve:ssm:/jameswilliams/${config.envName}/webiny/api-url}}`,
        WEBINY_API_TOKEN: `{{resolve:secretsmanager:jameswilliams/${config.envName}/webiny/api-token:SecretString}}`,
        RECAPTCHA_SECRET_KEY: `{{resolve:secretsmanager:jameswilliams/${config.envName}/recaptcha/secret-key:SecretString}}`,
        COGNITO_USER_POOL_ID: `{{resolve:ssm:/jameswilliams/${config.envName}/cognito/user-pool-id}}`,
        COGNITO_CLIENT_ID: `{{resolve:ssm:/jameswilliams/${config.envName}/cognito/client-id}}`,
        FAN_PREFERENCES_TABLE: `{{resolve:ssm:/jameswilliams/${config.envName}/dynamodb/fan-preferences-table}}`,
        FAN_DELETION_AUDIT_TABLE: `{{resolve:ssm:/jameswilliams/${config.envName}/dynamodb/fan-deletion-audit-table}}`,
        KMS_KEY_ARN: `{{resolve:ssm:/jameswilliams/${config.envName}/kms/fan-data-key-arn}}`,
        SES_FROM_EMAIL: `{{resolve:ssm:/jameswilliams/${config.envName}/ses/from-email}}`,
        CONTACT_RECIPIENT_EMAIL: `{{resolve:ssm:/jameswilliams/${config.envName}/ses/contact-recipient-email}}`,
        COOKIE_DOMAIN: config.envName === 'prod'
          ? '{{resolve:ssm:/jameswilliams/prod/cookie-domain}}'
          : config.domainName ?? 'd1nfcqgwk0mjlu.cloudfront.net',
        NEXT_PUBLIC_APP_URL: config.envName === 'prod'
          ? '{{resolve:ssm:/jameswilliams/prod/app-url}}'
          : `https://${config.domainName ?? 'd1nfcqgwk0mjlu.cloudfront.net'}`,
      },
    });

    // Allow Lambda to send emails via SES (scoped to the configured domain identity)
    lambdaRole.addToPolicy(new iam.PolicyStatement({
      effect: iam.Effect.ALLOW,
      actions: ['ses:SendEmail', 'ses:SendRawEmail'],
      resources: (config.envName === 'prod'
        ? ['jameswilliamsmusic.com']
        : ['jameswilliamsmusic.store', 'jameswilliamsmusic@gmail.com']
      ).map(identity => `arn:aws:ses:${this.region}:${this.account}:identity/${identity}`),
    }));

    // --- API Gateway HTTP API ---
    const lambdaIntegration = new apigwIntegrations.HttpLambdaIntegration(
      'LambdaIntegration',
      this.lambdaFunction
    );

    this.httpApi = new apigw.HttpApi(this, 'HttpApi', {
      apiName: `${prefix}-api`,
      defaultIntegration: lambdaIntegration,
    });

    // --- CloudFront Distribution ---
    const apiEndpointDomain = `${this.httpApi.httpApiId}.execute-api.${this.region}.amazonaws.com`;

    // Custom domain names (only when domainName is configured and certificate is provided)
    let domainNames: string[] | undefined;

    if (config.domainName && props.certificate) {
      domainNames = [config.domainName];
      // Only add www for prod
      if (config.envName === 'prod') {
        domainNames.push(`www.${config.domainName}`);
      } else if (config.domainName === 'dev.jameswilliamsmusic.com') {
        domainNames.push('dev.jameswilliamsmusic.store');
      }
    }

    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: new origins.HttpOrigin(apiEndpointDomain),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
      },
      comment: `${prefix} distribution`,
      ...(props.certificate && { certificate: props.certificate }),
      ...(domainNames && { domainNames }),
    });

    if (config.envName === 'dev' && config.domainName === 'dev.jameswilliamsmusic.com' && props.certificate) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'PreviewZone', {
        hostedZoneId: 'Z0707417X1MX9LVEEQHS',
        zoneName: 'jameswilliamsmusic.com',
      });
      const preview = {
        zone,
        recordName: config.domainName,
        target: route53.RecordTarget.fromAlias(new CloudFrontTarget(this.distribution)),
      };
      new route53.ARecord(this, 'PreviewIPv4', preview);
      new route53.AaaaRecord(this, 'PreviewIPv6', preview);
    }

    // --- Cognito User Pool ---
    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `${prefix}-users`,
      passwordPolicy: {
        minLength: 8,
      },
      selfSignUpEnabled: true,
      signInAliases: {
        email: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cognito.UserPoolClient(this, 'UserPoolClient', {
      userPool: this.userPool,
      userPoolClientName: `${prefix}-app-client`,
      authFlows: {
        userSrp: true,
      },
    });

    // --- Outputs ---
    new cdk.CfnOutput(this, 'CloudFrontUrl', {
      value: `https://${this.distribution.distributionDomainName}`,
      description: 'CloudFront distribution URL',
    });

    new cdk.CfnOutput(this, 'ApiGatewayUrl', {
      value: `https://${apiEndpointDomain}`,
      description: 'API Gateway endpoint URL',
    });

    new cdk.CfnOutput(this, 'LambdaFunctionName', {
      value: this.lambdaFunction.functionName,
      description: 'Lambda function name (use in web app CI)',
    });

    new cdk.CfnOutput(this, 'EcrRepositoryUri', {
      value: this.repository.repositoryUri,
      description: 'ECR repository URI (use in web app CI)',
    });

    new cdk.CfnOutput(this, 'LambdaRoleArn', {
      value: lambdaRole.roleArn,
      exportName: `${prefix}-lambda-role-arn`,
    });

    if (config.domainName && props.certificate) {
      new cdk.CfnOutput(this, 'CustomDomain', {
        value: config.domainName,
        description: 'Custom domain name configured on CloudFront',
      });
    }
  }
}
