import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { CertificateStack } from '../../lib/certificate-stack';
import { InfraStack } from '../../lib/infra-stack';

test('development preserves the legacy alias and routes both address families', () => {
  const app = new cdk.App();
  const env = { account: '123456789012', region: 'ap-southeast-2' };
  const domainName = 'dev.jameswilliamsmusic.com';
  const legacy = 'dev.jameswilliamsmusic.store';
  const cert = new CertificateStack(app, 'DevCert', {
    env, domainName, subjectAlternativeNames: [legacy],
  });
  const stack = new InfraStack(app, 'DevApp', {
    env, certificate: cert.certificate,
    config: { ...env, domainName, envName: 'dev', lambdaMemorySize: 512, lambdaTimeout: 30 },
  });
  const template = Template.fromStack(stack);
  template.hasResourceProperties('AWS::CloudFront::Distribution', {
    DistributionConfig: { Aliases: [domainName, legacy], IPV6Enabled: true },
  });
  for (const Type of ['A', 'AAAA']) {
    template.hasResourceProperties('AWS::Route53::RecordSet', { Name: domainName + '.', Type });
  }
  template.hasResourceProperties('AWS::Lambda::Function', {
    Environment: { Variables: {
      COOKIE_DOMAIN: domainName,
      NEXT_PUBLIC_APP_URL: 'https://' + domainName,
      CONTACT_RECIPIENT_EMAIL: '{{resolve:ssm:/jameswilliams/dev/ses/contact-recipient-email}}',
    } },
  });
});
