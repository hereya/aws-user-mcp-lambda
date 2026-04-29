import * as cdk from "aws-cdk-lib/core";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
import * as authorizers from "aws-cdk-lib/aws-apigatewayv2-authorizers";
import * as route53 from "aws-cdk-lib/aws-route53";
import * as targets from "aws-cdk-lib/aws-route53-targets";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import { Construct } from "constructs";
import * as path from "path";

/**
 * Slim sibling of `hereya/aws-mcp-app-lambda`.
 *
 * Provisions a Lambda + HTTP API for an MCP server authenticated by
 * hereya-cloud user-level OAuth tokens (kind: "user", with `user_id` +
 * `workspace_ids`). The MCP handler enforces workspace-level consent itself
 * by calling hereya-cloud APIs; the authorizer here only verifies the JWT
 * signature, expiry, and that the token kind is "user".
 *
 * Compared to aws-mcp-app-lambda this stack is intentionally thin:
 *  - No Postgres / RDS proxy
 *  - No S3 bucket
 *  - No Cognito / Postmark / per-app sub-Lambdas
 *  - No CloudFront, no frontend authorizer, no auth-lambda
 *  - No SSM secrets, no hereyaProjectEnv injection
 */
export class AwsUserMcpLambdaStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const hereyaProjectRootDir = process.env["hereyaProjectRootDir"];
    if (!hereyaProjectRootDir) {
      throw new Error("hereyaProjectRootDir environment variable is required");
    }

    const customDomain = process.env["customDomain"];
    if (!customDomain) {
      throw new Error("customDomain environment variable is required");
    }

    const oauthServerUrl = process.env["oauthServerUrl"];
    if (!oauthServerUrl) {
      throw new Error("oauthServerUrl environment variable is required");
    }

    const hereyaCloudApiUrl =
      process.env["hereyaCloudApiUrl"] ?? oauthServerUrl;

    const lambdaTimeout = process.env["lambdaTimeout"]
      ? parseInt(process.env["lambdaTimeout"])
      : 30;
    const handlerName = process.env["handler"] ?? "handler.handler";

    const customDomainZone =
      process.env["customDomainZone"] ?? extractDomainZone(customDomain);
    if (!customDomainZone) {
      throw new Error(
        `Could not determine hosted zone from customDomain "${customDomain}". ` +
          `Pass customDomainZone explicitly.`
      );
    }

    // -----------------------------------------------------------------------
    // Lambda: MCP handler
    // -----------------------------------------------------------------------

    const fn = new lambda.Function(this, "Handler", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: handlerName,
      code: lambda.Code.fromAsset(path.join(hereyaProjectRootDir, "dist")),
      memorySize: 512,
      timeout: cdk.Duration.seconds(lambdaTimeout),
      environment: {
        OAUTH_SERVER_URL: oauthServerUrl,
        HEREYA_CLOUD_API_URL: hereyaCloudApiUrl,
      },
    });

    // -----------------------------------------------------------------------
    // Authorizer: user-OAuth JWT verifier (no org binding)
    // -----------------------------------------------------------------------

    const authorizerFn = new lambda.Function(this, "AuthorizerHandler", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: lambda.Code.fromAsset(path.join(__dirname, "authorizer")),
      memorySize: 128,
      timeout: cdk.Duration.seconds(10),
      environment: {
        OAUTH_SERVER_URL: oauthServerUrl,
      },
    });

    const httpAuthorizer = new authorizers.HttpLambdaAuthorizer(
      "HereyaUserAuthorizer",
      authorizerFn,
      {
        responseTypes: [authorizers.HttpLambdaResponseType.SIMPLE],
        resultsCacheTtl: cdk.Duration.minutes(5),
      }
    );

    // -----------------------------------------------------------------------
    // HTTP API + routes
    // -----------------------------------------------------------------------

    const httpApi = new apigwv2.HttpApi(this, "HttpApi", {
      apiName: this.stackName,
      corsPreflight: {
        allowOrigins: ["*"],
        allowMethods: [apigwv2.CorsHttpMethod.POST, apigwv2.CorsHttpMethod.OPTIONS],
        allowHeaders: ["Authorization", "Content-Type"],
      },
    });

    const lambdaIntegration = new integrations.HttpLambdaIntegration(
      "LambdaIntegration",
      fn
    );

    httpApi.addRoutes({
      path: "/mcp",
      methods: [apigwv2.HttpMethod.POST],
      integration: lambdaIntegration,
      authorizer: httpAuthorizer,
    });

    // -----------------------------------------------------------------------
    // Custom domain + DNS (cert provisioned here, validated against the
    // hereyalab hosted zone)
    // -----------------------------------------------------------------------

    const hostedZone = route53.HostedZone.fromLookup(this, "HostedZone", {
      domainName: customDomainZone,
    });

    const certificate = new acm.Certificate(this, "Certificate", {
      domainName: customDomain,
      validation: acm.CertificateValidation.fromDns(hostedZone),
    });

    const domainName = new apigwv2.DomainName(this, "DomainName", {
      domainName: customDomain,
      certificate,
    });

    new apigwv2.ApiMapping(this, "ApiMapping", {
      api: httpApi,
      domainName,
    });

    new route53.ARecord(this, "AliasRecord", {
      zone: hostedZone,
      recordName: customDomain,
      target: route53.RecordTarget.fromAlias(
        new targets.ApiGatewayv2DomainProperties(
          domainName.regionalDomainName,
          domainName.regionalHostedZoneId
        )
      ),
    });

    new route53.AaaaRecord(this, "AliasRecordAAAA", {
      zone: hostedZone,
      recordName: customDomain,
      target: route53.RecordTarget.fromAlias(
        new targets.ApiGatewayv2DomainProperties(
          domainName.regionalDomainName,
          domainName.regionalHostedZoneId
        )
      ),
    });

    // -----------------------------------------------------------------------
    // Outputs
    // -----------------------------------------------------------------------

    new cdk.CfnOutput(this, "MCP_ENDPOINT_URL", {
      value: `https://${customDomain}/mcp`,
    });
    new cdk.CfnOutput(this, "LAMBDA_FUNCTION_NAME", {
      value: fn.functionName,
    });
  }
}

function extractDomainZone(
  customDomain: string | undefined
): string | undefined {
  if (!customDomain) return undefined;
  const parts = customDomain.split(".");
  if (parts.length < 2) throw new Error("Invalid domain name: " + customDomain);
  return parts.length === 2 ? customDomain : parts.slice(1).join(".");
}
