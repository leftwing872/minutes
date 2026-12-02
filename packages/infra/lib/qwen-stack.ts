import { Stack, type StackProps, Duration, CfnOutput, TimeZone, RemovalPolicy } from "aws-cdk-lib";
import type { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sagemaker from "aws-cdk-lib/aws-sagemaker";
import * as appscaling from "aws-cdk-lib/aws-applicationautoscaling";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import { DockerImageAsset, Platform } from "aws-cdk-lib/aws-ecr-assets";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

export interface QwenStackProps extends StackProps {
  /** 조각 입력 / 결과 출력 버킷. 비면 이 스택이 전용 버킷(minutes-qwen-<account>-<region>)을 만든다 —
   *  SageMaker 비동기 추론은 엔드포인트와 같은 리전의 S3 만 받으므로 메인 스택과 리전이 다를 때 필수 */
  dataBucketName?: string;
  endpointName: string;
  /** 인스턴스 타입 우선순위 목록(최대 5). 용량 부족이면 다음 타입으로 폴백 (SageMaker InstancePools) */
  instanceTypes: string[];
  /** false 면 0↔1 오토스케일 타겟을 만들지 않음. SageMaker 는 스케일 타겟이 등록된 변형의 인스턴스 타입 변경을 거부하므로,
   *  타입 교체는 2단계로 한다: (1) `-c qwenScaling=false -c qwenInstanceTypes=<기존 순서>` 로 배포해 타겟만 해제
   *  → (2) 플래그 없이 배포(타입 변경 + 재등록). CloudFormation 은 리소스 삭제를 업데이트 뒤 cleanup 단계에서 하므로
   *  (1)에 타입 변경을 함께 넣으면 Endpoint 업데이트가 먼저 실행되어 거부된다(2026-12-01 실측).
   *  또 예열/해제 Lambda(warm.ts) 가 같은 resourceId 로 RegisterScalableTarget 을 호출하므로 두 단계 사이에 녹음·파이프라인이 없어야 한다. */
  autoscaling?: boolean;
  /** 평일 KST "HH-HH" 동안 MinCapacity 1 유지 (예: "05-18"). 아침 콜드스타트 때 GPU 용량을 못 잡는 문제를 피하기 위해
   *  한 번 잡은 인스턴스를 업무 시간 내내 붙들어 둔다. 비면 요청이 있을 때만 0→1. */
  warmWindow?: string;
}

/** Qwen 전용 입출력 버킷 이름. 메인 스택(다른 리전)이 참조할 수 있도록 결정적 이름을 쓴다 */
export const qwenBucketName = (account: string, region: string) => `minutes-qwen-${account}-${region}`;

/** "HH-HH" → [start, end). 형식이 틀리면 throw */
export function parseWarmWindow(s: string | undefined): { start: number; end: number } | null {
  if (!s) return null;
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(s.trim());
  if (!m) throw new Error(`qwenWarmWindow 형식은 "HH-HH" 입니다: ${s}`);
  const start = Number(m[1]), end = Number(m[2]);
  if (start < 0 || end > 24 || start >= end) throw new Error(`qwenWarmWindow 범위가 잘못되었습니다: ${s}`);
  return { start, end };
}

/**
 * Qwen3-ASR 를 SageMaker 비동기 추론 엔드포인트로 호스팅.
 * 요청이 없으면 0대로 축소되고, 큐에 요청이 쌓이면 1대 기동 (콜드스타트 수 분).
 */
export class QwenStack extends Stack {
  constructor(scope: Construct, id: string, props: QwenStackProps) {
    super(scope, id, props);
    const data = props.dataBucketName
      ? s3.Bucket.fromBucketName(this, "Data", props.dataBucketName)
      : new s3.Bucket(this, "Data", {
          bucketName: qwenBucketName(this.account, this.region),
          blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
          encryption: s3.BucketEncryption.S3_MANAGED,
          enforceSSL: true,
          lifecycleRules: [{ expiration: Duration.days(7) }], // 조각·결과는 파이프라인이 끝나면 쓸모 없음
          removalPolicy: RemovalPolicy.DESTROY,
          autoDeleteObjects: true,
        });
    const bucketName = props.dataBucketName ?? data.bucketName;

    const image = new DockerImageAsset(this, "Image", {
      directory: path.resolve(here, "../../qwen-asr"),
      platform: Platform.LINUX_AMD64,
      // SageMaker 는 OCI 매니페스트(application/vnd.oci.image.manifest.v1+json)를 거부한다("Unsupported manifest media type").
      // Docker Desktop(containerd 이미지 스토어)은 기본으로 OCI 로 푸시하므로 Docker v2 스키마로 강제.
      // 추가로 provenance 증명(attestation)이 붙으면 OCI 인덱스가 되므로 배포 시 BUILDX_NO_DEFAULT_ATTESTATIONS=1 이 필요하다
      // (infra 의 `npm run deploy` 스크립트가 설정; cdk CLI 가 docker 를 띄우므로 app 코드에서는 못 넣는다).
      outputs: ["type=image,oci-mediatypes=false"],
    });

    const role = new iam.Role(this, "ExecutionRole", {
      assumedBy: new iam.ServicePrincipal("sagemaker.amazonaws.com"),
      description: "minutes Qwen3-ASR SageMaker endpoint execution role",
    });
    image.repository.grantPull(role);
    data.grantReadWrite(role, "meetings/*");
    data.grantReadWrite(role, "qwen-async/*");
    role.addToPolicy(new iam.PolicyStatement({
      actions: ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams", "cloudwatch:PutMetricData", "ecr:GetAuthorizationToken"],
      resources: ["*"],
    }));

    const model = new sagemaker.CfnModel(this, "Model", {
      executionRoleArn: role.roleArn,
      primaryContainer: { image: image.imageUri, environment: { MODEL_ID: "Qwen/Qwen3-ASR-1.7B" } },
    });
    model.node.addDependency(role);

    const variantName = "AllTraffic";
    const endpointConfig = new sagemaker.CfnEndpointConfig(this, "EndpointConfig", {
      productionVariants: [{
        variantName, modelName: model.attrModelName, initialInstanceCount: 1,
        // 특정 GPU 타입(g5.xlarge 등)이 아침 시간대에 자주 품절되므로 우선순위 폴백 풀로 구성
        instancePools: props.instanceTypes.map((instanceType, i) => ({ instanceType, priority: i + 1 })),
        variantInstanceProvisionTimeoutInSeconds: 900, // 모든 풀이 실패했을 때 용량 대기 상한
        containerStartupHealthCheckTimeoutInSeconds: 1800,
      }],
      asyncInferenceConfig: {
        outputConfig: { s3OutputPath: `s3://${bucketName}/qwen-async/out/`, s3FailurePath: `s3://${bucketName}/qwen-async/fail/` },
        clientConfig: { maxConcurrentInvocationsPerInstance: 1 }, // 컨테이너가 추론을 직렬화하므로 2 이상이면 두 번째 요청이 타임아웃으로 실패
      },
    });
    const endpoint = new sagemaker.CfnEndpoint(this, "Endpoint", { endpointName: props.endpointName, endpointConfigName: endpointConfig.attrEndpointConfigName });

    // ---------- 0 ↔ 1 오토스케일 ----------
    if (props.autoscaling !== false) this.addAutoscaling(endpoint, props.endpointName, variantName, parseWarmWindow(props.warmWindow));

    new CfnOutput(this, "EndpointName", { value: props.endpointName });
    new CfnOutput(this, "BucketName", { value: bucketName });
    new CfnOutput(this, "EndpointArn", { value: endpoint.ref });
    new CfnOutput(this, "ImageUri", { value: image.imageUri });
  }

  private addAutoscaling(endpoint: sagemaker.CfnEndpoint, endpointName: string, variantName: string, warm: { start: number; end: number } | null) {
    const target = new appscaling.ScalableTarget(this, "ScalableTarget", {
      serviceNamespace: appscaling.ServiceNamespace.SAGEMAKER,
      resourceId: `endpoint/${endpointName}/variant/${variantName}`,
      scalableDimension: "sagemaker:variant:DesiredInstanceCount",
      minCapacity: 0, maxCapacity: 1,
    });
    target.node.addDependency(endpoint);
    // 큐 길이 기준 추적: 백로그가 없으면 쿨다운 후 0대로
    target.scaleToTrackMetric("Backlog", {
      customMetric: new cloudwatch.Metric({
        namespace: "AWS/SageMaker", metricName: "ApproximateBacklogSizePerInstance",
        dimensionsMap: { EndpointName: endpointName }, statistic: "Average", period: Duration.minutes(1),
      }),
      targetValue: 3, scaleInCooldown: Duration.minutes(10), scaleOutCooldown: Duration.minutes(1),
    });
    // 0대 상태에서 요청이 들어오면 1대 기동
    target.scaleOnMetric("ColdStart", {
      metric: new cloudwatch.Metric({
        namespace: "AWS/SageMaker", metricName: "HasBacklogWithoutCapacity",
        dimensionsMap: { EndpointName: endpointName }, statistic: "Average", period: Duration.minutes(1),
      }),
      adjustmentType: appscaling.AdjustmentType.CHANGE_IN_CAPACITY,
      scalingSteps: [{ lower: 0, upper: 1, change: 0 }, { lower: 1, change: 1 }],
      cooldown: Duration.minutes(5), evaluationPeriods: 1, datapointsToAlarm: 1,
    });
    // 평일 업무 시간대 예약 스케일링: 시작 시각에 Min 1(인스턴스 확보·유지), 종료 시각에 Min 0(유휴 시 축소).
    // server/pipeline/warm.ts 의 예열·해제도 같은 창을 보고 Min 값을 정한다 (QWEN_WARM_WINDOW).
    if (warm) {
      const tz = TimeZone.ASIA_SEOUL;
      target.scaleOnSchedule("WarmWindowStart", {
        schedule: appscaling.Schedule.cron({ minute: "0", hour: String(warm.start), weekDay: "MON-FRI" }),
        timeZone: tz, minCapacity: 1, maxCapacity: 1,
      });
      target.scaleOnSchedule("WarmWindowEnd", {
        schedule: appscaling.Schedule.cron({ minute: "0", hour: String(warm.end), weekDay: "MON-FRI" }),
        timeZone: tz, minCapacity: 0, maxCapacity: 1,
      });
    }
  }
}
