#!/usr/bin/env node
import * as cdk from "aws-cdk-lib/core";
import { AwsUserMcpLambdaStack } from "../lib/aws-user-mcp-lambda-stack";

const app = new cdk.App();
new AwsUserMcpLambdaStack(app, process.env.STACK_NAME!, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});
