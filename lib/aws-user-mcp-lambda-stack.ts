import * as cdk from "aws-cdk-lib/core";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigwv2 from "aws-cdk-lib/aws-apigatewayv2";
import * as integrations from "aws-cdk-lib/aws-apigatewayv2-integrations";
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
 * `workspace_ids`).
 *
 * Auth is enforced **inside the MCP Lambda itself** (not by an API Gateway
 * authorizer) so the 401 response can carry a `WWW-Authenticate` header that
 * points MCP clients at the OAuth discovery document, per RFC 9728 / the MCP
 * authorization spec. HTTP API v2's "simple" Lambda authorizer cannot set
 * response headers when denying, which is why discovery has to happen in the
 * handler.
 *
 * The same handler also serves the discovery routes
 * `/.well-known/oauth-protected-resource` and
 * `/.well-known/oauth-authorization-server`, both unauthenticated.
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

    const mcpResourceUrl = `https://${customDomain}/mcp`;

    // -----------------------------------------------------------------------
    // Lambda: MCP handler (also serves OAuth discovery routes)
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
        MCP_RESOURCE_URL: mcpResourceUrl,
      },
    });

    // -----------------------------------------------------------------------
    // HTTP API + routes
    // -----------------------------------------------------------------------

    const httpApi = new apigwv2.HttpApi(this, "HttpApi", {
      apiName: this.stackName,
      corsPreflight: {
        allowOrigins: ["*"],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowHeaders: ["Authorization", "Content-Type"],
      },
    });

    const lambdaIntegration = new integrations.HttpLambdaIntegration(
      "LambdaIntegration",
      fn
    );

    // POST /mcp — auth verified inside the Lambda. No API Gateway authorizer
    // (HTTP API v2 simple authorizers cannot set WWW-Authenticate on 401).
    httpApi.addRoutes({
      path: "/mcp",
      methods: [apigwv2.HttpMethod.POST],
      integration: lambdaIntegration,
    });

    // OAuth Protected Resource discovery (RFC 9728). Unauthenticated.
    httpApi.addRoutes({
      path: "/.well-known/oauth-protected-resource",
      methods: [apigwv2.HttpMethod.GET],
      integration: lambdaIntegration,
    });

    // Some MCP clients pre-fetch the AS metadata directly from the resource
    // server. The handler responds with a 302 to the upstream OAuth server's
    // own metadata document.
    httpApi.addRoutes({
      path: "/.well-known/oauth-authorization-server",
      methods: [apigwv2.HttpMethod.GET],
      integration: lambdaIntegration,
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
      value: mcpResourceUrl,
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
